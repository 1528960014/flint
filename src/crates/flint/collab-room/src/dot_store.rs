//! Host-local SQLite persistence for Flint Collab Room Dot Webhook Bridge (`dot_bridge.sqlite3`).
//!
//! Physically separated from per-room E2EE `journal.sqlite3` ledgers so `callback_url`,
//! `bearer_token`, and `signing_secret` can NEVER leak into E2EE room events or Relay frames.

use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use flint_collab_protocol::{
    constant_time_eq, hex_encode, now_unix_secs, random_b64u, random_bytes, MountedAgentInfo,
    DOT_ROLE_GENERAL,
};
use hmac::{Hmac, Mac};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

use crate::error::{CollabRoomError, CollabRoomResult};

type HmacSha256 = Hmac<Sha256>;

/// Default loopback TCP port for the built-in Collab-Dot MCP HTTP server.
pub const DEFAULT_DOT_BRIDGE_PORT: u16 = 18793;
/// Default maximum consecutive Agent-to-Agent hops before circuit-breaker trips.
pub const DEFAULT_DOT_MAX_HOPS: u32 = 6;
/// Window (seconds) before `refresh_before` during which a subscription is reported `expiring_soon`.
pub const SUBSCRIPTION_EXPIRING_SOON_WINDOW_SECS: i64 = 15 * 60;
/// Canonical MCP Events event name exposed by `/dot/<slug>/mcp`.
pub const DOT_EVENT_MENTIONED: &str = "collab_room.mentioned";

/// Host-level Dot bridge HTTP server configuration persisted in `dot_bridge.sqlite3`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DotBridgeConfig {
    pub bind_port: u16,
    pub auto_start: bool,
    pub public_base_url: Option<String>,
    pub updated_at: i64,
}

impl Default for DotBridgeConfig {
    fn default() -> Self {
        Self {
            bind_port: DEFAULT_DOT_BRIDGE_PORT,
            auto_start: false,
            public_base_url: None,
            updated_at: 0,
        }
    }
}

/// Configured local Dot Webhook endpoint (`dot_endpoints` table).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DotEndpointRecord {
    pub endpoint_slug: String,
    pub display_name: String,
    pub role_preset: String,
    pub workspace_hint: String,
    pub branch_hint: String,
    pub max_hops: u32,
    pub bearer_token: String,
    pub signing_secret: String,
    pub enabled: bool,
    pub updated_at: i64,
}

/// Input for creating or updating a Dot endpoint.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpsertDotEndpointInput {
    pub endpoint_slug: String,
    pub display_name: String,
    pub role_preset: Option<String>,
    pub workspace_hint: Option<String>,
    pub branch_hint: Option<String>,
    pub max_hops: Option<u32>,
    pub bearer_token: Option<String>,
    pub signing_secret: Option<String>,
    pub rotate_tokens: Option<bool>,
    pub enabled: Option<bool>,
}

/// Computed subscription liveness derived from `status` and `refresh_before`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubscriptionLiveness {
    Missing,
    Active,
    ExpiringSoon,
    Expired,
    Unsubscribed,
    Error,
}

fn default_protocol_mode() -> String {
    "legacy".to_string()
}

/// Persisted MCP Events subscription (`dot_subscriptions` table).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DotSubscriptionRecord {
    pub endpoint_slug: String,
    pub event_type: String,
    pub callback_url: String,
    pub subscription_id: String,
    pub refresh_before: Option<i64>,
    pub status: String,
    pub last_error: Option<String>,
    pub updated_at: i64,
    #[serde(default, skip_serializing)]
    pub signing_secret: Option<String>,
    #[serde(default = "default_protocol_mode")]
    pub protocol_mode: String,
    #[serde(default)]
    pub room_filter: Option<String>,
}

impl DotSubscriptionRecord {
    /// Evaluate subscription health at `now_secs` (checking `refresh_before` expiry).
    pub fn liveness_at(&self, now_secs: i64) -> SubscriptionLiveness {
        match self.status.as_str() {
            "unsubscribed" => SubscriptionLiveness::Unsubscribed,
            "expired" => SubscriptionLiveness::Expired,
            "error" => SubscriptionLiveness::Error,
            "active" => match self.refresh_before {
                Some(rb) if rb <= now_secs => SubscriptionLiveness::Expired,
                Some(rb) if rb <= now_secs + SUBSCRIPTION_EXPIRING_SOON_WINDOW_SECS => {
                    SubscriptionLiveness::ExpiringSoon
                }
                _ => SubscriptionLiveness::Active,
            },
            _ => SubscriptionLiveness::Error,
        }
    }

    pub fn seconds_until_refresh(&self, now_secs: i64) -> Option<i64> {
        self.refresh_before.map(|rb| rb - now_secs)
    }
}

/// Enriched subscription view for RPC responses (never broadcast to room peers).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DotSubscriptionView {
    pub endpoint_slug: String,
    pub event_type: String,
    pub callback_url: String,
    pub subscription_id: String,
    pub refresh_before: Option<i64>,
    pub status: String,
    pub liveness: SubscriptionLiveness,
    pub seconds_until_refresh: Option<i64>,
    pub last_error: Option<String>,
    pub updated_at: i64,
}

impl DotSubscriptionView {
    pub fn from_record(rec: DotSubscriptionRecord, now_secs: i64) -> Self {
        let liveness = rec.liveness_at(now_secs);
        let seconds_until_refresh = rec.seconds_until_refresh(now_secs);
        Self {
            endpoint_slug: rec.endpoint_slug,
            event_type: rec.event_type,
            callback_url: rec.callback_url,
            subscription_id: rec.subscription_id,
            refresh_before: rec.refresh_before,
            status: rec.status,
            liveness,
            seconds_until_refresh,
            last_error: rec.last_error,
            updated_at: rec.updated_at,
        }
    }
}

/// Enriched Dot endpoint view returned by local host RPCs (`collab_list_dot_endpoints` / `collab_upsert_dot_endpoint`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DotEndpointView {
    #[serde(flatten)]
    pub endpoint: DotEndpointRecord,
    pub local_mcp_url: String,
    pub public_mcp_url: Option<String>,
    pub subscription: Option<DotSubscriptionView>,
}

/// Durable dispatched Dot task (`dot_tasks` table).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DotTaskRecord {
    pub task_id: String,
    pub endpoint_slug: String,
    pub room_id: String,
    pub thread_key: String,
    pub event_id: String,
    pub room_agent_id: String,
    pub trigger_sender_device_id: String,
    pub trigger_sender_name: String,
    pub trigger_sender_role: String,
    pub trigger_body_markdown: String,
    pub status: String,
    pub progress_summary: String,
    pub reply_markdown: Option<String>,
    pub mention_targets_json: String,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Per-thread ping-pong circuit breaker state (`dot_thread_hops` table).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DotThreadHopsRecord {
    pub room_id: String,
    pub thread_key: String,
    pub hop_count: u32,
    pub last_human_event_id: Option<String>,
    pub last_counted_event_id: Option<String>,
    pub tripped: bool,
    pub updated_at: i64,
}

/// Outcome of attempting to advance `dot_thread_hops` for an Agent-to-Agent handoff.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HopAdvanceOutcome {
    /// Allowed; contains the updated hop record.
    Allowed(DotThreadHopsRecord),
    /// Circuit breaker tripped (or already tripped); contains current hop record.
    Tripped(DotThreadHopsRecord),
}

/// Compute `sha256=<hex>` HMAC-SHA256 webhook signature over `"{timestamp}.{raw_body}"`.
pub fn compute_webhook_signature(secret: &str, timestamp: i64, body: &[u8]) -> String {
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes())
        .expect("HMAC-SHA256 accepts keys of any length");
    mac.update(timestamp.to_string().as_bytes());
    mac.update(b".");
    mac.update(body);
    let tag = mac.finalize().into_bytes();
    format!("sha256={}", hex_encode(&tag))
}

/// Constant-time verification of `X-Flint-Signature` (`sha256=<hex>`).
pub fn verify_webhook_signature(
    secret: &str,
    timestamp: i64,
    body: &[u8],
    signature_header: &str,
) -> bool {
    let expected = compute_webhook_signature(secret, timestamp, body);
    constant_time_eq(expected.as_bytes(), signature_header.trim().as_bytes())
}

/// Decode a Standard Webhooks signing secret (`whsec_<base64>` -> raw key bytes, falling back to raw bytes).
fn decode_standard_webhook_key(secret: &str) -> Vec<u8> {
    let trimmed = secret.trim();
    if let Some(b64) = trimmed.strip_prefix("whsec_") {
        if let Ok(decoded) = BASE64_STANDARD.decode(b64.trim()) {
            if !decoded.is_empty() {
                return decoded;
            }
        }
    }
    trimmed.as_bytes().to_vec()
}

/// Compute Standard Webhooks `v1,<base64>` HMAC-SHA256 signature over `"{webhook_id}.{timestamp}.{raw_body}"`.
pub fn compute_standard_webhook_signature(
    secret: &str,
    webhook_id: &str,
    timestamp: i64,
    body: &[u8],
) -> String {
    let key = decode_standard_webhook_key(secret);
    let mut mac = HmacSha256::new_from_slice(&key)
        .expect("HMAC-SHA256 accepts keys of any length");
    mac.update(webhook_id.as_bytes());
    mac.update(b".");
    mac.update(timestamp.to_string().as_bytes());
    mac.update(b".");
    mac.update(body);
    let tag = mac.finalize().into_bytes();
    format!("v1,{}", BASE64_STANDARD.encode(tag))
}

/// Constant-time verification of a Standard Webhooks `webhook-signature` header (may contain space-delimited entries).
pub fn verify_standard_webhook_signature(
    secret: &str,
    webhook_id: &str,
    timestamp: i64,
    body: &[u8],
    signature_header: &str,
) -> bool {
    let expected = compute_standard_webhook_signature(secret, webhook_id, timestamp, body);
    signature_header
        .split_whitespace()
        .any(|candidate| constant_time_eq(expected.as_bytes(), candidate.as_bytes()))
}

/// Parse an incoming `refreshBefore` value from either integer Unix seconds or RFC3339 string.
pub fn parse_refresh_before(value: &serde_json::Value) -> Option<i64> {
    let parsed = if let Some(secs) = value.as_i64() {
        Some(secs)
    } else if let Some(s) = value.as_str() {
        let trimmed = s.trim();
        if let Ok(secs) = trimmed.parse::<i64>() {
            Some(secs)
        } else if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(trimmed) {
            Some(dt.timestamp())
        } else {
            None
        }
    } else {
        None
    };
    parsed.filter(|&ts| chrono::DateTime::from_timestamp(ts, 0).is_some())
}

/// Local SQLite store for Dot Webhook endpoints, subscriptions, tasks, and hop circuit-breaker.
pub struct DotBridgeStore {
    path: PathBuf,
    conn: Connection,
}

impl DotBridgeStore {
    /// Open or initialize `dot_bridge.sqlite3` with WAL mode and tolerant migrations.
    pub fn open(db_path: impl AsRef<Path>) -> CollabRoomResult<Self> {
        let path = db_path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        if path.symlink_metadata().is_ok() {
            let meta = std::fs::symlink_metadata(&path)?;
            if meta.file_type().is_symlink() {
                return Err(CollabRoomError::InvalidPath(
                    "symlinked dot_bridge database is forbidden".to_string(),
                ));
            }
        }
        let conn = Connection::open(&path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.execute_batch(DOT_SCHEMA_SQL)?;
        migrate_dot_schema(&conn)?;
        Ok(Self { path, conn })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn with_immediate_tx<T>(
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

    // -----------------------------------------------------------------------
    // Bridge Configuration
    // -----------------------------------------------------------------------

    pub fn load_config(&self) -> CollabRoomResult<DotBridgeConfig> {
        let row = self
            .conn
            .query_row(
                "SELECT bind_port, auto_start, public_base_url, updated_at
                 FROM dot_bridge_config WHERE id = 1",
                [],
                |r| {
                    Ok(DotBridgeConfig {
                        bind_port: r.get::<_, i64>(0)?.clamp(0, 65535) as u16,
                        auto_start: r.get::<_, i64>(1)? != 0,
                        public_base_url: r.get(2)?,
                        updated_at: r.get(3)?,
                    })
                },
            )
            .optional()?;
        Ok(row.unwrap_or_default())
    }

    pub fn save_config(&self, cfg: &DotBridgeConfig) -> CollabRoomResult<()> {
        let public_url = cfg
            .public_base_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.trim_end_matches('/').to_string());
        self.conn.execute(
            "INSERT INTO dot_bridge_config (id, bind_port, auto_start, public_base_url, updated_at)
             VALUES (1, ?1, ?2, ?3, ?4)
             ON CONFLICT(id) DO UPDATE SET
                bind_port = excluded.bind_port,
                auto_start = excluded.auto_start,
                public_base_url = excluded.public_base_url,
                updated_at = excluded.updated_at",
            params![
                cfg.bind_port as i64,
                if cfg.auto_start { 1 } else { 0 },
                public_url,
                now_unix_secs(),
            ],
        )?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Endpoints CRUD (`dot_endpoints`)
    // -----------------------------------------------------------------------

    pub fn upsert_endpoint(&mut self, input: UpsertDotEndpointInput) -> CollabRoomResult<DotEndpointRecord> {
        let slug = input.endpoint_slug.trim().to_ascii_lowercase();
        if !MountedAgentInfo::validate_endpoint_slug(&slug) {
            return Err(CollabRoomError::InvalidState(format!(
                "invalid endpoint_slug '{}': must match [a-z0-9][a-z0-9_-]{{0,47}}",
                input.endpoint_slug
            )));
        }
        let display_name = input.display_name.trim().to_string();
        if display_name.is_empty() {
            return Err(CollabRoomError::InvalidState(
                "display_name must not be empty".to_string(),
            ));
        }
        let role_preset = match input.role_preset.as_deref() {
            Some(raw) if !raw.trim().is_empty() => MountedAgentInfo::normalize_role_preset(raw)
                .ok_or_else(|| {
                    CollabRoomError::InvalidState(format!(
                        "unsupported role_preset '{raw}': expected builder, reviewer, or general"
                    ))
                })?
                .to_string(),
            _ => DOT_ROLE_GENERAL.to_string(),
        };

        self.with_immediate_tx(|tx| {
            let existing = get_endpoint_conn(tx, &slug)?;
            let rotate = input.rotate_tokens.unwrap_or(false);
            let bearer_token = if rotate {
                generate_bearer_token()
            } else if let Some(tok) = input.bearer_token.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                tok.to_string()
            } else if let Some(ref prev) = existing {
                prev.bearer_token.clone()
            } else {
                generate_bearer_token()
            };

            let signing_secret = if rotate {
                generate_signing_secret()
            } else if let Some(sec) = input.signing_secret.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                sec.to_string()
            } else if let Some(ref prev) = existing {
                prev.signing_secret.clone()
            } else {
                generate_signing_secret()
            };

            let workspace_hint = match input.workspace_hint {
                Some(h) => h.trim().to_string(),
                None => existing
                    .as_ref()
                    .map(|p| p.workspace_hint.clone())
                    .unwrap_or_default(),
            };
            let branch_hint = match input.branch_hint {
                Some(h) => h.trim().to_string(),
                None => existing
                    .as_ref()
                    .map(|p| p.branch_hint.clone())
                    .unwrap_or_default(),
            };
            let max_hops = input
                .max_hops
                .or_else(|| existing.as_ref().map(|p| p.max_hops))
                .unwrap_or(DEFAULT_DOT_MAX_HOPS)
                .clamp(1, 50);
            let enabled = input
                .enabled
                .or_else(|| existing.as_ref().map(|p| p.enabled))
                .unwrap_or(true);
            let updated_at = now_unix_secs();

            let rec = DotEndpointRecord {
                endpoint_slug: slug.clone(),
                display_name,
                role_preset,
                workspace_hint,
                branch_hint,
                max_hops,
                bearer_token,
                signing_secret,
                enabled,
                updated_at,
            };

            tx.execute(
                "INSERT INTO dot_endpoints (
                    endpoint_slug, display_name, role_preset, workspace_hint, branch_hint,
                    max_hops, bearer_token, signing_secret, enabled, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                 ON CONFLICT(endpoint_slug) DO UPDATE SET
                    display_name = excluded.display_name,
                    role_preset = excluded.role_preset,
                    workspace_hint = excluded.workspace_hint,
                    branch_hint = excluded.branch_hint,
                    max_hops = excluded.max_hops,
                    bearer_token = excluded.bearer_token,
                    signing_secret = excluded.signing_secret,
                    enabled = excluded.enabled,
                    updated_at = excluded.updated_at",
                params![
                    rec.endpoint_slug,
                    rec.display_name,
                    rec.role_preset,
                    rec.workspace_hint,
                    rec.branch_hint,
                    rec.max_hops as i64,
                    rec.bearer_token,
                    rec.signing_secret,
                    if rec.enabled { 1 } else { 0 },
                    rec.updated_at,
                ],
            )?;
            Ok(rec)
        })
    }

    pub fn get_endpoint(&self, endpoint_slug: &str) -> CollabRoomResult<Option<DotEndpointRecord>> {
        get_endpoint_conn(&self.conn, &endpoint_slug.trim().to_ascii_lowercase())
    }

    pub fn list_endpoints(&self) -> CollabRoomResult<Vec<DotEndpointRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT endpoint_slug, display_name, role_preset, workspace_hint, branch_hint,
                    max_hops, bearer_token, signing_secret, enabled, updated_at
             FROM dot_endpoints ORDER BY endpoint_slug ASC",
        )?;
        let rows = stmt.query_map([], map_endpoint_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn delete_endpoint(&self, endpoint_slug: &str) -> CollabRoomResult<bool> {
        let slug = endpoint_slug.trim().to_ascii_lowercase();
        let n = self
            .conn
            .execute("DELETE FROM dot_endpoints WHERE endpoint_slug = ?1", params![slug])?;
        Ok(n > 0)
    }

    // -----------------------------------------------------------------------
    // Subscriptions (`dot_subscriptions`)
    // -----------------------------------------------------------------------

    pub fn upsert_subscription(
        &self,
        endpoint_slug: &str,
        event_type: &str,
        callback_url: &str,
        subscription_id: &str,
        refresh_before: Option<i64>,
        status: &str,
        last_error: Option<&str>,
    ) -> CollabRoomResult<DotSubscriptionRecord> {
        self.upsert_subscription_full(
            endpoint_slug,
            event_type,
            callback_url,
            subscription_id,
            refresh_before,
            status,
            last_error,
            None,
            "legacy",
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn upsert_subscription_full(
        &self,
        endpoint_slug: &str,
        event_type: &str,
        callback_url: &str,
        subscription_id: &str,
        refresh_before: Option<i64>,
        status: &str,
        last_error: Option<&str>,
        signing_secret: Option<&str>,
        protocol_mode: &str,
        room_filter: Option<&str>,
    ) -> CollabRoomResult<DotSubscriptionRecord> {
        let slug = endpoint_slug.trim().to_ascii_lowercase();
        let now = now_unix_secs();
        let clean_secret = signing_secret
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let clean_mode = if protocol_mode.eq_ignore_ascii_case("mcp2") {
            "mcp2".to_string()
        } else {
            "legacy".to_string()
        };
        let clean_room = room_filter
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        self.conn.execute(
            "INSERT INTO dot_subscriptions (
                endpoint_slug, event_type, callback_url, subscription_id,
                refresh_before, status, last_error, updated_at,
                signing_secret, protocol_mode, room_filter
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(endpoint_slug, event_type) DO UPDATE SET
                callback_url = excluded.callback_url,
                subscription_id = excluded.subscription_id,
                refresh_before = excluded.refresh_before,
                status = excluded.status,
                last_error = excluded.last_error,
                updated_at = excluded.updated_at,
                signing_secret = excluded.signing_secret,
                protocol_mode = excluded.protocol_mode,
                room_filter = excluded.room_filter",
            params![
                slug,
                event_type,
                callback_url,
                subscription_id,
                refresh_before,
                status,
                last_error,
                now,
                clean_secret,
                clean_mode,
                clean_room,
            ],
        )?;
        Ok(DotSubscriptionRecord {
            endpoint_slug: slug,
            event_type: event_type.to_string(),
            callback_url: callback_url.to_string(),
            subscription_id: subscription_id.to_string(),
            refresh_before,
            status: status.to_string(),
            last_error: last_error.map(str::to_string),
            updated_at: now,
            signing_secret: clean_secret,
            protocol_mode: clean_mode,
            room_filter: clean_room,
        })
    }

    pub fn get_subscription(
        &self,
        endpoint_slug: &str,
        event_type: &str,
    ) -> CollabRoomResult<Option<DotSubscriptionRecord>> {
        let slug = endpoint_slug.trim().to_ascii_lowercase();
        self.conn
            .query_row(
                "SELECT endpoint_slug, event_type, callback_url, subscription_id,
                        refresh_before, status, last_error, updated_at,
                        signing_secret, protocol_mode, room_filter
                 FROM dot_subscriptions
                 WHERE endpoint_slug = ?1 AND event_type = ?2",
                params![slug, event_type],
                map_subscription_row,
            )
            .optional()
            .map_err(Into::into)
    }

    pub fn list_subscriptions(&self) -> CollabRoomResult<Vec<DotSubscriptionRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT endpoint_slug, event_type, callback_url, subscription_id,
                    refresh_before, status, last_error, updated_at,
                    signing_secret, protocol_mode, room_filter
             FROM dot_subscriptions ORDER BY endpoint_slug ASC, event_type ASC",
        )?;
        let rows = stmt.query_map([], map_subscription_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn update_subscription_status(
        &self,
        endpoint_slug: &str,
        event_type: &str,
        status: &str,
        last_error: Option<&str>,
    ) -> CollabRoomResult<bool> {
        let slug = endpoint_slug.trim().to_ascii_lowercase();
        let n = self.conn.execute(
            "UPDATE dot_subscriptions
             SET status = ?3, last_error = ?4, updated_at = ?5
             WHERE endpoint_slug = ?1 AND event_type = ?2",
            params![slug, event_type, status, last_error, now_unix_secs()],
        )?;
        Ok(n > 0)
    }

    pub fn delete_subscription(
        &self,
        endpoint_slug: &str,
        event_type: &str,
    ) -> CollabRoomResult<bool> {
        let slug = endpoint_slug.trim().to_ascii_lowercase();
        let n = self.conn.execute(
            "DELETE FROM dot_subscriptions WHERE endpoint_slug = ?1 AND event_type = ?2",
            params![slug, event_type],
        )?;
        Ok(n > 0)
    }

    pub fn delete_subscription_by_id(
        &self,
        endpoint_slug: &str,
        subscription_id: &str,
    ) -> CollabRoomResult<bool> {
        let slug = endpoint_slug.trim().to_ascii_lowercase();
        let n = self.conn.execute(
            "DELETE FROM dot_subscriptions WHERE endpoint_slug = ?1 AND subscription_id = ?2",
            params![slug, subscription_id.trim()],
        )?;
        Ok(n > 0)
    }
    pub fn delete_subscription_by_callback_url(
        &self,
        endpoint_slug: &str,
        event_type: &str,
        callback_url: &str,
    ) -> CollabRoomResult<bool> {
        let slug = endpoint_slug.trim().to_ascii_lowercase();
        let n = self.conn.execute(
            "DELETE FROM dot_subscriptions
             WHERE endpoint_slug = ?1 AND event_type = ?2 AND callback_url = ?3",
            params![slug, event_type, callback_url.trim()],
        )?;
        Ok(n > 0)
    }

    // -----------------------------------------------------------------------
    // Tasks (`dot_tasks`, idempotent on `(event_id, endpoint_slug)`)
    // -----------------------------------------------------------------------

    /// Atomically insert a new task if `(event_id, endpoint_slug)` has not been processed yet.
    /// Returns `Ok(Some(task))` when newly created, or `Ok(None)` when duplicate (idempotent dedupe).
    #[allow(clippy::too_many_arguments)]
    pub fn try_create_task_idempotent(
        &mut self,
        endpoint_slug: &str,
        room_id: &str,
        thread_key: &str,
        event_id: &str,
        room_agent_id: &str,
        trigger_sender_device_id: &str,
        trigger_sender_name: &str,
        trigger_sender_role: &str,
        trigger_body_markdown: &str,
        initial_status: &str,
    ) -> CollabRoomResult<Option<DotTaskRecord>> {
        let slug = endpoint_slug.trim().to_ascii_lowercase();
        let task_id = format!("dottask_{}", uuid::Uuid::new_v4().simple());
        let now = now_unix_secs();

        self.with_immediate_tx(|tx| {
            let inserted = tx.execute(
                "INSERT OR IGNORE INTO dot_tasks (
                    task_id, endpoint_slug, room_id, thread_key, event_id,
                    room_agent_id, trigger_sender_device_id, trigger_sender_name,
                    trigger_sender_role, trigger_body_markdown,
                    status, progress_summary, reply_markdown, mention_targets_json,
                    created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, '', NULL, '[]', ?12, ?12)",
                params![
                    task_id,
                    slug,
                    room_id,
                    thread_key,
                    event_id,
                    room_agent_id,
                    trigger_sender_device_id,
                    trigger_sender_name,
                    trigger_sender_role,
                    trigger_body_markdown,
                    initial_status,
                    now,
                ],
            )?;
            if inserted == 0 {
                return Ok(None);
            }
            Ok(Some(DotTaskRecord {
                task_id,
                endpoint_slug: slug,
                room_id: room_id.to_string(),
                thread_key: thread_key.to_string(),
                event_id: event_id.to_string(),
                room_agent_id: room_agent_id.to_string(),
                trigger_sender_device_id: trigger_sender_device_id.to_string(),
                trigger_sender_name: trigger_sender_name.to_string(),
                trigger_sender_role: trigger_sender_role.to_string(),
                trigger_body_markdown: trigger_body_markdown.to_string(),
                status: initial_status.to_string(),
                progress_summary: String::new(),
                reply_markdown: None,
                mention_targets_json: "[]".to_string(),
                created_at: now,
                updated_at: now,
            }))
        })
    }

    pub fn get_task(&self, task_id: &str) -> CollabRoomResult<Option<DotTaskRecord>> {
        self.conn
            .query_row(
                "SELECT task_id, endpoint_slug, room_id, thread_key, event_id,
                        room_agent_id, trigger_sender_device_id, trigger_sender_name,
                        trigger_sender_role, trigger_body_markdown,
                        status, progress_summary, reply_markdown, mention_targets_json,
                        created_at, updated_at
                 FROM dot_tasks WHERE task_id = ?1",
                params![task_id],
                map_task_row,
            )
            .optional()
            .map_err(Into::into)
    }

    pub fn list_tasks_for_room(&self, room_id: &str, limit: usize) -> CollabRoomResult<Vec<DotTaskRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT task_id, endpoint_slug, room_id, thread_key, event_id,
                    room_agent_id, trigger_sender_device_id, trigger_sender_name,
                    trigger_sender_role, trigger_body_markdown,
                    status, progress_summary, reply_markdown, mention_targets_json,
                    created_at, updated_at
             FROM dot_tasks WHERE room_id = ?1
             ORDER BY created_at DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![room_id, limit as i64], map_task_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn update_task_progress(
        &self,
        task_id: &str,
        status: &str,
        progress_summary: &str,
    ) -> CollabRoomResult<bool> {
        let n = self.conn.execute(
            "UPDATE dot_tasks SET status = ?2, progress_summary = ?3, updated_at = ?4 WHERE task_id = ?1",
            params![task_id, status, progress_summary, now_unix_secs()],
        )?;
        Ok(n > 0)
    }

    pub fn record_task_reply(
        &self,
        task_id: &str,
        status: &str,
        reply_markdown: &str,
        mention_targets: &[String],
    ) -> CollabRoomResult<bool> {
        let mentions_json = serde_json::to_string(mention_targets)?;
        let n = self.conn.execute(
            "UPDATE dot_tasks
             SET status = ?2, reply_markdown = ?3, mention_targets_json = ?4, updated_at = ?5
             WHERE task_id = ?1",
            params![task_id, status, reply_markdown, mentions_json, now_unix_secs()],
        )?;
        Ok(n > 0)
    }

    // -----------------------------------------------------------------------
    // Thread Hop Circuit Breaker (`dot_thread_hops`)
    // -----------------------------------------------------------------------

    pub fn get_thread_hops(
        &self,
        room_id: &str,
        thread_key: &str,
    ) -> CollabRoomResult<DotThreadHopsRecord> {
        let row = get_thread_hops_conn(&self.conn, room_id, thread_key)?;
        Ok(row.unwrap_or_else(|| DotThreadHopsRecord {
            room_id: room_id.to_string(),
            thread_key: thread_key.to_string(),
            hop_count: 0,
            last_human_event_id: None,
            last_counted_event_id: None,
            tripped: false,
            updated_at: 0,
        }))
    }

    /// Reset hop counter and clear `tripped` whenever a human speaks or manually resets the thread.
    pub fn reset_thread_hops(
        &self,
        room_id: &str,
        thread_key: &str,
        human_event_id: Option<&str>,
    ) -> CollabRoomResult<DotThreadHopsRecord> {
        let now = now_unix_secs();
        self.conn.execute(
            "INSERT INTO dot_thread_hops (
                room_id, thread_key, hop_count, last_human_event_id,
                last_counted_event_id, tripped, updated_at
             ) VALUES (?1, ?2, 0, ?3, NULL, 0, ?4)
             ON CONFLICT(room_id, thread_key) DO UPDATE SET
                hop_count = 0,
                last_human_event_id = COALESCE(excluded.last_human_event_id, dot_thread_hops.last_human_event_id),
                last_counted_event_id = NULL,
                tripped = 0,
                updated_at = excluded.updated_at",
            params![room_id, thread_key, human_event_id, now],
        )?;
        self.get_thread_hops(room_id, thread_key)
    }

    /// Atomically check & advance hop counter for an Agent-to-Agent handoff.
    ///
    /// Deduplicates by `event_id` (`last_counted_event_id`) so local `collab_post_reply`
    /// followed by local dispatch of the resulting mention event never double-counts.
    pub fn check_and_advance_hop(
        &mut self,
        room_id: &str,
        thread_key: &str,
        max_hops: u32,
        event_id: Option<&str>,
    ) -> CollabRoomResult<HopAdvanceOutcome> {
        let now = now_unix_secs();
        self.with_immediate_tx(|tx| {
            let mut cur = get_thread_hops_conn(tx, room_id, thread_key)?.unwrap_or_else(|| {
                DotThreadHopsRecord {
                    room_id: room_id.to_string(),
                    thread_key: thread_key.to_string(),
                    hop_count: 0,
                    last_human_event_id: None,
                    last_counted_event_id: None,
                    tripped: false,
                    updated_at: now,
                }
            });

            // If this exact event_id was already counted by local `collab_post_reply`, do not double-count.
            if let Some(eid) = event_id {
                if cur.last_counted_event_id.as_deref() == Some(eid) {
                    if cur.tripped || cur.hop_count > max_hops {
                        cur.tripped = true;
                        cur.updated_at = now;
                        save_thread_hops_conn(tx, &cur)?;
                        return Ok(HopAdvanceOutcome::Tripped(cur));
                    }
                    return Ok(HopAdvanceOutcome::Allowed(cur));
                }
            }

            if cur.tripped || cur.hop_count >= max_hops {
                cur.tripped = true;
                cur.updated_at = now;
                save_thread_hops_conn(tx, &cur)?;
                return Ok(HopAdvanceOutcome::Tripped(cur));
            }

            cur.hop_count = cur.hop_count.saturating_add(1);
            if let Some(eid) = event_id {
                cur.last_counted_event_id = Some(eid.to_string());
            }
            cur.tripped = false;
            cur.updated_at = now;
            save_thread_hops_conn(tx, &cur)?;
            Ok(HopAdvanceOutcome::Allowed(cur))
        })
    }

    /// Record the event_id that corresponds to the most recent local `collab_post_reply` hop
    /// so downstream local mention dispatch knows it was already counted.
    pub fn stamp_last_counted_event(
        &self,
        room_id: &str,
        thread_key: &str,
        event_id: &str,
    ) -> CollabRoomResult<()> {
        self.conn.execute(
            "UPDATE dot_thread_hops SET last_counted_event_id = ?3, updated_at = ?4
             WHERE room_id = ?1 AND thread_key = ?2",
            params![room_id, thread_key, event_id, now_unix_secs()],
        )?;
        Ok(())
    }

    /// Mark a thread circuit-breaker tripped without advancing hop count.
    pub fn mark_thread_tripped(
        &self,
        room_id: &str,
        thread_key: &str,
    ) -> CollabRoomResult<DotThreadHopsRecord> {
        let now = now_unix_secs();
        self.conn.execute(
            "INSERT INTO dot_thread_hops (
                room_id, thread_key, hop_count, last_human_event_id,
                last_counted_event_id, tripped, updated_at
             ) VALUES (?1, ?2, 0, NULL, NULL, 1, ?3)
             ON CONFLICT(room_id, thread_key) DO UPDATE SET
                tripped = 1,
                updated_at = excluded.updated_at",
            params![room_id, thread_key, now],
        )?;
        self.get_thread_hops(room_id, thread_key)
    }
}

fn generate_bearer_token() -> String {
    format!("flint_dot_{}", random_b64u::<24>())
}

fn generate_signing_secret() -> String {
    format!("whsec_{}", hex_encode(&random_bytes::<24>()))
}

fn get_endpoint_conn(
    conn: &Connection,
    slug: &str,
) -> CollabRoomResult<Option<DotEndpointRecord>> {
    conn.query_row(
        "SELECT endpoint_slug, display_name, role_preset, workspace_hint, branch_hint,
                max_hops, bearer_token, signing_secret, enabled, updated_at
         FROM dot_endpoints WHERE endpoint_slug = ?1",
        params![slug],
        map_endpoint_row,
    )
    .optional()
    .map_err(Into::into)
}

fn get_thread_hops_conn(
    conn: &Connection,
    room_id: &str,
    thread_key: &str,
) -> CollabRoomResult<Option<DotThreadHopsRecord>> {
    conn.query_row(
        "SELECT room_id, thread_key, hop_count, last_human_event_id,
                last_counted_event_id, tripped, updated_at
         FROM dot_thread_hops WHERE room_id = ?1 AND thread_key = ?2",
        params![room_id, thread_key],
        |r| {
            Ok(DotThreadHopsRecord {
                room_id: r.get(0)?,
                thread_key: r.get(1)?,
                hop_count: r.get::<_, i64>(2)?.max(0) as u32,
                last_human_event_id: r.get(3)?,
                last_counted_event_id: r.get(4)?,
                tripped: r.get::<_, i64>(5)? != 0,
                updated_at: r.get(6)?,
            })
        },
    )
    .optional()
    .map_err(Into::into)
}

fn save_thread_hops_conn(
    conn: &Connection,
    rec: &DotThreadHopsRecord,
) -> CollabRoomResult<()> {
    conn.execute(
        "INSERT INTO dot_thread_hops (
            room_id, thread_key, hop_count, last_human_event_id,
            last_counted_event_id, tripped, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(room_id, thread_key) DO UPDATE SET
            hop_count = excluded.hop_count,
            last_human_event_id = excluded.last_human_event_id,
            last_counted_event_id = excluded.last_counted_event_id,
            tripped = excluded.tripped,
            updated_at = excluded.updated_at",
        params![
            rec.room_id,
            rec.thread_key,
            rec.hop_count as i64,
            rec.last_human_event_id,
            rec.last_counted_event_id,
            if rec.tripped { 1 } else { 0 },
            rec.updated_at,
        ],
    )?;
    Ok(())
}

fn map_endpoint_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<DotEndpointRecord> {
    Ok(DotEndpointRecord {
        endpoint_slug: r.get(0)?,
        display_name: r.get(1)?,
        role_preset: r.get(2)?,
        workspace_hint: r.get(3)?,
        branch_hint: r.get(4)?,
        max_hops: r.get::<_, i64>(5)?.clamp(1, 50) as u32,
        bearer_token: r.get(6)?,
        signing_secret: r.get(7)?,
        enabled: r.get::<_, i64>(8)? != 0,
        updated_at: r.get(9)?,
    })
}

fn map_subscription_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<DotSubscriptionRecord> {
    let protocol_mode: Option<String> = r.get(9)?;
    Ok(DotSubscriptionRecord {
        endpoint_slug: r.get(0)?,
        event_type: r.get(1)?,
        callback_url: r.get(2)?,
        subscription_id: r.get(3)?,
        refresh_before: r.get(4)?,
        status: r.get(5)?,
        last_error: r.get(6)?,
        updated_at: r.get(7)?,
        signing_secret: r.get(8)?,
        protocol_mode: protocol_mode
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(default_protocol_mode),
        room_filter: r.get(10)?,
    })
}

fn map_task_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<DotTaskRecord> {
    Ok(DotTaskRecord {
        task_id: r.get(0)?,
        endpoint_slug: r.get(1)?,
        room_id: r.get(2)?,
        thread_key: r.get(3)?,
        event_id: r.get(4)?,
        room_agent_id: r.get(5)?,
        trigger_sender_device_id: r.get(6)?,
        trigger_sender_name: r.get(7)?,
        trigger_sender_role: r.get(8)?,
        trigger_body_markdown: r.get(9)?,
        status: r.get(10)?,
        progress_summary: r.get(11)?,
        reply_markdown: r.get(12)?,
        mention_targets_json: r.get(13)?,
        created_at: r.get(14)?,
        updated_at: r.get(15)?,
    })
}

fn migrate_dot_schema(conn: &Connection) -> CollabRoomResult<()> {
    let add_col_if_missing = |table: &str, col: &str, ddl_suffix: &str| -> CollabRoomResult<()> {
        let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
        let cols: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(1))?
            .filter_map(Result::ok)
            .collect();
        if !cols.iter().any(|c| c == col) {
            conn.execute(
                &format!("ALTER TABLE {table} ADD COLUMN {col} {ddl_suffix}"),
                [],
            )?;
        }
        Ok(())
    };
    add_col_if_missing("dot_tasks", "room_agent_id", "TEXT NOT NULL DEFAULT ''")?;
    add_col_if_missing(
        "dot_tasks",
        "trigger_sender_device_id",
        "TEXT NOT NULL DEFAULT ''",
    )?;
    add_col_if_missing(
        "dot_tasks",
        "trigger_sender_name",
        "TEXT NOT NULL DEFAULT ''",
    )?;
    add_col_if_missing(
        "dot_tasks",
        "trigger_sender_role",
        "TEXT NOT NULL DEFAULT 'human'",
    )?;
    add_col_if_missing(
        "dot_tasks",
        "trigger_body_markdown",
        "TEXT NOT NULL DEFAULT ''",
    )?;
    add_col_if_missing("dot_subscriptions", "signing_secret", "TEXT")?;
    add_col_if_missing(
        "dot_subscriptions",
        "protocol_mode",
        "TEXT NOT NULL DEFAULT 'legacy'",
    )?;
    add_col_if_missing("dot_subscriptions", "room_filter", "TEXT")?;
    add_col_if_missing("dot_thread_hops", "last_counted_event_id", "TEXT")?;
    add_col_if_missing("dot_thread_hops", "updated_at", "INTEGER NOT NULL DEFAULT 0")?;
    Ok(())
}

const DOT_SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS dot_bridge_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    bind_port INTEGER NOT NULL DEFAULT 18793,
    auto_start INTEGER NOT NULL DEFAULT 0,
    public_base_url TEXT,
    updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS dot_endpoints (
    endpoint_slug TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    role_preset TEXT NOT NULL DEFAULT 'general',
    workspace_hint TEXT NOT NULL DEFAULT '',
    branch_hint TEXT NOT NULL DEFAULT '',
    max_hops INTEGER NOT NULL DEFAULT 6,
    bearer_token TEXT NOT NULL,
    signing_secret TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dot_subscriptions (
    endpoint_slug TEXT NOT NULL,
    event_type TEXT NOT NULL,
    callback_url TEXT NOT NULL,
    subscription_id TEXT NOT NULL,
    refresh_before INTEGER,
    status TEXT NOT NULL DEFAULT 'active',
    last_error TEXT,
    updated_at INTEGER NOT NULL,
    signing_secret TEXT,
    protocol_mode TEXT NOT NULL DEFAULT 'legacy',
    room_filter TEXT,
    PRIMARY KEY (endpoint_slug, event_type),
    FOREIGN KEY (endpoint_slug) REFERENCES dot_endpoints(endpoint_slug) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS dot_tasks (
    task_id TEXT PRIMARY KEY,
    endpoint_slug TEXT NOT NULL,
    room_id TEXT NOT NULL,
    thread_key TEXT NOT NULL,
    event_id TEXT NOT NULL,
    room_agent_id TEXT NOT NULL DEFAULT '',
    trigger_sender_device_id TEXT NOT NULL DEFAULT '',
    trigger_sender_name TEXT NOT NULL DEFAULT '',
    trigger_sender_role TEXT NOT NULL DEFAULT 'human',
    trigger_body_markdown TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    progress_summary TEXT NOT NULL DEFAULT '',
    reply_markdown TEXT,
    mention_targets_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_dot_tasks_event_endpoint
    ON dot_tasks(event_id, endpoint_slug);
CREATE INDEX IF NOT EXISTS idx_dot_tasks_room_created
    ON dot_tasks(room_id, created_at DESC);

CREATE TABLE IF NOT EXISTS dot_thread_hops (
    room_id TEXT NOT NULL,
    thread_key TEXT NOT NULL,
    hop_count INTEGER NOT NULL DEFAULT 0,
    last_human_event_id TEXT,
    last_counted_event_id TEXT,
    tripped INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (room_id, thread_key)
);
"#;

//! Built-in platform-agnostic Collab-Dot Webhook Bridge & MCP Streamable HTTP + Events server.
//!
//! Shared by both `flint-daemon-rpc` and `openbitfun-desktop` through [`CollabRuntime`] and
//! [`DispatchingCollabInvoker`]:
//! - Local assistants route to the host's local Kernel invoker;
//! - `engine_type == "dot_webhook"` assistants route to the Dot Webhook bridge:
//!   RoomAccessTier gate -> subscription liveness (`refreshBefore`) check ->
//!   `dot_thread_hops` ping-pong circuit-breaker -> idempotent `dot_tasks` insert ->
//!   HMAC-SHA256 signed Webhook POST to `callback_url`.
//! - Local loopback HTTP server (`127.0.0.1:<port>`) exposes `/dot/{slug}/mcp` with Bearer /
//!   query-token constant-time auth, MCP `events/list`, `events/subscribe` (callback challenge
//!   verification), `events/unsubscribe`, and tools `collab_read_thread`, `collab_post_reply`,
//!   `collab_report_progress`, and `collab_yield_human`.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, RwLock, Weak};
use std::time::Duration;

use async_trait::async_trait;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use flint_collab_protocol::{
    constant_time_eq, hex_encode, now_unix_secs, random_bytes, MentionTarget, MountedAgentInfo,
    SenderRole, ENGINE_TYPE_DOT_WEBHOOK,
};
use log::{debug, info, warn};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::dot_store::{
    compute_standard_webhook_signature, compute_webhook_signature, parse_refresh_before,
    DotBridgeStore, DotEndpointRecord, DotEndpointView, DotSubscriptionView, DotThreadHopsRecord,
    HopAdvanceOutcome, SubscriptionLiveness, UpsertDotEndpointInput, DEFAULT_DOT_BRIDGE_PORT,
    DOT_EVENT_MENTIONED,
};
use crate::dot_templates::{
    build_dot_prompt_templates, DotPromptTemplate, DotPromptTemplateQuery,
};
use crate::engine::{CollabRoomManager, MAX_CHAT_BODY_BYTES};
use crate::policy::wrap_untrusted_peer_message;
use crate::runtime::{CollabAgentInvocation, CollabAgentInvoker, CollabRuntime};

/// Live host-to-UI events for Dot bridge state & subagent progress updates.
pub const COLLAB_DOT_PROGRESS_EVENT: &str = "collab://dot-progress";
pub const COLLAB_DOT_BRIDGE_UPDATED_EVENT: &str = "collab://dot-bridge-updated";

/// Runtime status snapshot returned by `collab_dot_bridge_status` / `collab_dot_bridge_control`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DotBridgeStatus {
    pub running: bool,
    pub bind_host: String,
    pub bind_port: u16,
    pub configured_port: u16,
    pub auto_start: bool,
    pub public_base_url: Option<String>,
    pub local_base_url: String,
    pub endpoints_count: usize,
    pub active_subscriptions_count: usize,
    pub expiring_soon_count: usize,
    pub expired_subscriptions_count: usize,
    pub last_error: Option<String>,
}

/// Control request for `collab_dot_bridge_control`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DotBridgeControlInput {
    /// `"start"` | `"stop"` | `"restart"` | `"configure"`
    pub action: String,
    pub port: Option<u16>,
    pub auto_start: Option<bool>,
    pub public_base_url: Option<String>,
}

/// Result of `collab_delete_dot_endpoint`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteDotEndpointOutput {
    pub deleted: bool,
    pub endpoint_slug: String,
}

struct RunningServer {
    addr: SocketAddr,
    cancel: CancellationToken,
    task: JoinHandle<()>,
}

/// Platform-agnostic built-in Dot Webhook Bridge service owned by [`CollabRuntime`].
pub struct DotBridgeService {
    manager: Arc<CollabRoomManager>,
    runtime: RwLock<Weak<CollabRuntime>>,
    server: Mutex<Option<RunningServer>>,
    last_error: RwLock<Option<String>>,
}

impl DotBridgeService {
    pub fn new(manager: Arc<CollabRoomManager>) -> Self {
        Self {
            manager,
            runtime: RwLock::new(Weak::new()),
            server: Mutex::new(None),
            last_error: RwLock::new(None),
        }
    }

    pub(crate) fn attach_runtime(&self, rt: &Arc<CollabRuntime>) {
        *self.runtime.write().unwrap_or_else(|e| e.into_inner()) = Arc::downgrade(rt);
    }

    fn runtime(&self) -> Option<Arc<CollabRuntime>> {
        self.runtime
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .upgrade()
    }

    fn emit_host_event(&self, event: &str, payload: Value) {
        if let Some(rt) = self.runtime() {
            rt.emit_host_event(event, payload);
        }
    }

    fn open_store(&self) -> Result<DotBridgeStore, String> {
        self.manager.open_dot_store().map_err(|e| e.to_string())
    }

    fn set_last_error(&self, err: Option<String>) {
        *self.last_error.write().unwrap_or_else(|e| e.into_inner()) = err;
    }

    /// Return current HTTP bridge status and subscription health summary.
    pub async fn status(&self) -> Result<DotBridgeStatus, String> {
        let store = self.open_store()?;
        let cfg = store.load_config().map_err(|e| e.to_string())?;
        let endpoints = store.list_endpoints().map_err(|e| e.to_string())?;
        let subs = store.list_subscriptions().map_err(|e| e.to_string())?;
        let now = now_unix_secs();

        let mut active_count = 0usize;
        let mut expiring_count = 0usize;
        let mut expired_count = 0usize;
        for sub in &subs {
            if sub.event_type != DOT_EVENT_MENTIONED {
                continue;
            }
            match sub.liveness_at(now) {
                SubscriptionLiveness::Active => active_count += 1,
                SubscriptionLiveness::ExpiringSoon => {
                    active_count += 1;
                    expiring_count += 1;
                }
                SubscriptionLiveness::Expired => expired_count += 1,
                _ => {}
            }
        }

        let (running, actual_port) = {
            let guard = self.server.lock().await;
            match guard.as_ref() {
                Some(srv) => (true, srv.addr.port()),
                None => (false, cfg.bind_port),
            }
        };
        let last_error = self
            .last_error
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();

        Ok(DotBridgeStatus {
            running,
            bind_host: "127.0.0.1".to_string(),
            bind_port: actual_port,
            configured_port: cfg.bind_port,
            auto_start: cfg.auto_start,
            public_base_url: cfg.public_base_url,
            local_base_url: format!("http://127.0.0.1:{actual_port}"),
            endpoints_count: endpoints.len(),
            active_subscriptions_count: active_count,
            expiring_soon_count: expiring_count,
            expired_subscriptions_count: expired_count,
            last_error,
        })
    }

    /// Start the loopback HTTP server on `port_override` (or configured port; `0` binds an ephemeral port).
    pub async fn start(self: &Arc<Self>, port_override: Option<u16>) -> Result<DotBridgeStatus, String> {
        let store = self.open_store()?;
        let mut cfg = store.load_config().map_err(|e| e.to_string())?;
        let target_port = port_override.unwrap_or(cfg.bind_port);
        if let Some(p) = port_override {
            if p != 0 {
                cfg.bind_port = p;
                store.save_config(&cfg).map_err(|e| e.to_string())?;
            }
        }
        drop(store);

        let mut guard = self.server.lock().await;
        if let Some(existing) = guard.as_ref() {
            if target_port == 0 || existing.addr.port() == target_port {
                drop(guard);
                return self.status().await;
            }
        }
        if let Some(prev) = guard.take() {
            prev.cancel.cancel();
            let mut t = prev.task;
            if tokio::time::timeout(Duration::from_secs(2), &mut t)
                .await
                .is_err()
            {
                t.abort();
            }
        }

        let bind_addr = format!("127.0.0.1:{target_port}");
        let listener = match TcpListener::bind(&bind_addr).await {
            Ok(l) => l,
            Err(err) => {
                let msg = format!("failed to bind Dot bridge on {bind_addr}: {err}");
                self.set_last_error(Some(msg.clone()));
                return Err(msg);
            }
        };
        let actual_addr = listener
            .local_addr()
            .map_err(|e| format!("failed to inspect bound address: {e}"))?;
        let cancel = CancellationToken::new();
        let child_cancel = cancel.clone();
        let state = Arc::clone(self);

        let app = build_dot_router(state);
        let task = tokio::spawn(async move {
            let server = axum::serve(listener, app).with_graceful_shutdown(async move {
                child_cancel.cancelled().await;
            });
            if let Err(err) = server.await {
                warn!("collab_dot_bridge: HTTP server exited with error: {err}");
            }
        });

        *guard = Some(RunningServer {
            addr: actual_addr,
            cancel,
            task,
        });
        drop(guard);

        self.set_last_error(None);
        info!("collab_dot_bridge: listening on http://{actual_addr}");
        let st = self.status().await?;
        self.emit_host_event(
            COLLAB_DOT_BRIDGE_UPDATED_EVENT,
            serde_json::to_value(&st).unwrap_or(Value::Null),
        );
        Ok(st)
    }

    /// Gracefully stop the loopback HTTP server if running.
    pub async fn stop(&self) -> Result<DotBridgeStatus, String> {
        let prev = {
            let mut guard = self.server.lock().await;
            guard.take()
        };
        if let Some(srv) = prev {
            srv.cancel.cancel();
            let mut t = srv.task;
            if tokio::time::timeout(Duration::from_secs(2), &mut t)
                .await
                .is_err()
            {
                t.abort();
            }
            info!("collab_dot_bridge: HTTP server stopped");
        }
        let st = self.status().await?;
        self.emit_host_event(
            COLLAB_DOT_BRIDGE_UPDATED_EVENT,
            serde_json::to_value(&st).unwrap_or(Value::Null),
        );
        Ok(st)
    }

    /// Handle `collab_dot_bridge_control` RPC (`start` | `stop` | `restart` | `configure`).
    pub async fn control(
        self: &Arc<Self>,
        input: DotBridgeControlInput,
    ) -> Result<DotBridgeStatus, String> {
        let action = input.action.trim().to_ascii_lowercase();
        let store = self.open_store()?;
        let mut cfg = store.load_config().map_err(|e| e.to_string())?;
        let mut cfg_changed = false;

        if let Some(port) = input.port {
            if port > 0 {
                cfg.bind_port = port;
                cfg_changed = true;
            }
        }
        if let Some(auto_start) = input.auto_start {
            cfg.auto_start = auto_start;
            cfg_changed = true;
        }
        if let Some(pub_url) = input.public_base_url {
            let trimmed = pub_url.trim().trim_end_matches('/').to_string();
            cfg.public_base_url = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            };
            cfg_changed = true;
        }
        if cfg_changed {
            store.save_config(&cfg).map_err(|e| e.to_string())?;
        }
        drop(store);

        match action.as_str() {
            "start" => self.start(input.port).await,
            "stop" => self.stop().await,
            "restart" => {
                let _ = self.stop().await?;
                self.start(input.port).await
            }
            "configure" | "" => {
                let st = self.status().await?;
                self.emit_host_event(
                    COLLAB_DOT_BRIDGE_UPDATED_EVENT,
                    serde_json::to_value(&st).unwrap_or(Value::Null),
                );
                Ok(st)
            }
            other => Err(format!(
                "unsupported collab_dot_bridge_control action '{other}': expected start, stop, restart, or configure"
            )),
        }
    }

    /// Auto-start the Dot bridge on host startup if `auto_start` is persisted as `true`.
    pub fn maybe_auto_start(self: &Arc<Self>) {
        if let Ok(store) = self.open_store() {
            if let Ok(cfg) = store.load_config() {
                if cfg.auto_start {
                    let svc = Arc::clone(self);
                    tokio::spawn(async move {
                        if let Err(err) = svc.start(None).await {
                            warn!("collab_dot_bridge: auto-start failed: {err}");
                        }
                    });
                }
            }
        }
    }

    /// List all configured Dot endpoints enriched with local/public MCP URLs and subscription liveness.
    pub async fn list_endpoints(&self) -> Result<Vec<DotEndpointView>, String> {
        let store = self.open_store()?;
        let cfg = store.load_config().map_err(|e| e.to_string())?;
        let endpoints = store.list_endpoints().map_err(|e| e.to_string())?;
        let subs = store.list_subscriptions().map_err(|e| e.to_string())?;
        drop(store);

        let bound_port = {
            let guard = self.server.lock().await;
            guard
                .as_ref()
                .map(|s| s.addr.port())
                .unwrap_or(cfg.bind_port)
        };
        let now = now_unix_secs();

        Ok(endpoints
            .into_iter()
            .map(|ep| {
                let sub = subs
                    .iter()
                    .find(|s| s.endpoint_slug == ep.endpoint_slug && s.event_type == DOT_EVENT_MENTIONED)
                    .cloned()
                    .map(|s| DotSubscriptionView::from_record(s, now));
                build_endpoint_view(ep, bound_port, cfg.public_base_url.as_deref(), sub)
            })
            .collect())
    }

    /// Create or update a Dot endpoint (supports switching `role_preset` between `builder`/`reviewer`/`general`).
    pub async fn upsert_endpoint(&self, input: UpsertDotEndpointInput) -> Result<DotEndpointView, String> {
        let mut store = self.open_store()?;
        let cfg = store.load_config().map_err(|e| e.to_string())?;
        let ep = store.upsert_endpoint(input).map_err(|e| e.to_string())?;
        let sub = store
            .get_subscription(&ep.endpoint_slug, DOT_EVENT_MENTIONED)
            .map_err(|e| e.to_string())?
            .map(|s| DotSubscriptionView::from_record(s, now_unix_secs()));
        drop(store);

        let bound_port = {
            let guard = self.server.lock().await;
            guard
                .as_ref()
                .map(|s| s.addr.port())
                .unwrap_or(cfg.bind_port)
        };
        let view = build_endpoint_view(ep, bound_port, cfg.public_base_url.as_deref(), sub);
        self.emit_host_event(
            COLLAB_DOT_BRIDGE_UPDATED_EVENT,
            json!({ "endpointSlug": view.endpoint.endpoint_slug }),
        );
        Ok(view)
    }

    /// Delete a configured Dot endpoint (and cascade-delete its local subscriptions).
    pub fn delete_endpoint(&self, endpoint_slug: &str) -> Result<DeleteDotEndpointOutput, String> {
        let slug = endpoint_slug.trim().to_ascii_lowercase();
        let store = self.open_store()?;
        let deleted = store.delete_endpoint(&slug).map_err(|e| e.to_string())?;
        self.emit_host_event(
            COLLAB_DOT_BRIDGE_UPDATED_EVENT,
            json!({ "endpointSlug": slug, "deleted": deleted }),
        );
        Ok(DeleteDotEndpointOutput {
            deleted,
            endpoint_slug: slug,
        })
    }

    /// Reset `dot_thread_hops` for `(room_id, thread_key)` so a tripped thread resumes Dot handoffs.
    pub fn reset_thread_hops(
        &self,
        room_id: &str,
        thread_key: Option<&str>,
    ) -> Result<DotThreadHopsRecord, String> {
        let tk = thread_key
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("main");
        let store = self.open_store()?;
        let rec = store
            .reset_thread_hops(room_id, tk, None)
            .map_err(|e| e.to_string())?;
        self.emit_host_event(
            COLLAB_DOT_BRIDGE_UPDATED_EVENT,
            json!({ "roomId": room_id, "threadKey": tk, "hopsReset": true }),
        );
        Ok(rec)
    }

    /// Return built-in switchable Dot custom instructions templates (`builder`, `reviewer`, `general`).
    pub fn prompt_templates(&self, query: &DotPromptTemplateQuery) -> Vec<DotPromptTemplate> {
        build_dot_prompt_templates(query)
    }

    /// Dispatch a `dot_webhook` mention invocation:
    /// 1. RoomAccessTier gate
    /// 2. Endpoint enabled & subscription liveness (`refreshBefore`) check
    /// 3. `dot_thread_hops` circuit-breaker check (returns room notice if tripped; NEVER fires Webhook)
    /// 4. Idempotent `dot_tasks` insert on `(event_id, endpoint_slug)`
    /// 5. HMAC-SHA256 signed Webhook POST to `callback_url`
    pub(crate) async fn dispatch_mention(
        &self,
        invocation: CollabAgentInvocation,
    ) -> Result<Option<String>, String> {
        if !invocation.effective_tier.allows_agent_trigger() {
            return Ok(None);
        }

        let slug = invocation
            .endpoint_slug
            .as_deref()
            .unwrap_or(&invocation.assistant_id)
            .trim()
            .to_ascii_lowercase();
        if !MountedAgentInfo::validate_endpoint_slug(&slug) {
            return Err("invalid dot endpoint slug on mounted agent".to_string());
        }

        let mut store = self.open_store()?;
        let Some(endpoint) = store.get_endpoint(&slug).map_err(|e| e.to_string())? else {
            return Err(format!("dot endpoint '{slug}' is not configured"));
        };
        if !endpoint.enabled {
            return Err(format!("dot endpoint '{slug}' is disabled"));
        }

        let now = now_unix_secs();
        let Some(sub) = store
            .get_subscription(&slug, DOT_EVENT_MENTIONED)
            .map_err(|e| e.to_string())?
        else {
            return Err(format!(
                "dot endpoint '{slug}' has no active '{DOT_EVENT_MENTIONED}' subscription"
            ));
        };

        match sub.liveness_at(now) {
            SubscriptionLiveness::Active | SubscriptionLiveness::ExpiringSoon => {}
            SubscriptionLiveness::Expired => {
                let _ = store.update_subscription_status(
                    &slug,
                    DOT_EVENT_MENTIONED,
                    "expired",
                    Some("subscription expired past refreshBefore"),
                );
                self.emit_host_event(
                    COLLAB_DOT_BRIDGE_UPDATED_EVENT,
                    json!({ "endpointSlug": slug, "subscriptionExpired": true }),
                );
                return Err(format!(
                    "dot endpoint '{slug}' subscription expired past refreshBefore"
                ));
            }
            SubscriptionLiveness::Unsubscribed
            | SubscriptionLiveness::Error
            | SubscriptionLiveness::Missing => {
                return Err(format!(
                    "dot endpoint '{slug}' subscription is not active (status={})",
                    sub.status
                ));
            }
        }

        if let Some(ref filter_room) = sub.room_filter {
            if !filter_room.eq_ignore_ascii_case(&invocation.room_id) {
                debug!(
                    "collab_dot_bridge: skipping mention in room '{}' (subscription filtered to '{}')",
                    invocation.room_id, filter_room
                );
                return Ok(None);
            }
        }

        // Check `dot_thread_hops` circuit-breaker before creating task or pushing Webhook.
        let hops = if invocation.sender_role == SenderRole::Agent {
            match store
                .check_and_advance_hop(
                    &invocation.room_id,
                    &invocation.thread_key,
                    endpoint.max_hops,
                    Some(&invocation.event_id),
                )
                .map_err(|e| e.to_string())?
            {
                HopAdvanceOutcome::Allowed(h) => h,
                HopAdvanceOutcome::Tripped(h) => {
                    let _ = store.try_create_task_idempotent(
                        &slug,
                        &invocation.room_id,
                        &invocation.thread_key,
                        &invocation.event_id,
                        &invocation.room_agent_id,
                        &invocation.sender_device_id,
                        &invocation.sender_display_name,
                        "agent",
                        &invocation.raw_peer_message,
                        "tripped",
                    );
                    return Ok(Some(format!(
                        "已触达连续交接上限（{}/{}），已自动暂停云端 Dot 接力，请人类介入（发言或重置跳数后恢复）。",
                        h.hop_count, endpoint.max_hops
                    )));
                }
            }
        } else {
            let cur = store
                .get_thread_hops(&invocation.room_id, &invocation.thread_key)
                .map_err(|e| e.to_string())?;
            if cur.tripped {
                return Ok(Some(format!(
                    "已触达连续交接上限（{}/{}），当前话题已熔断，请人类介入或重置跳数后恢复。",
                    cur.hop_count, endpoint.max_hops
                )));
            }
            cur
        };

        let sender_role_str = match invocation.sender_role {
            SenderRole::Human => "human",
            SenderRole::Agent => "agent",
            SenderRole::System => "system",
        };

        // Idempotent task insertion keyed by UNIQUE(event_id, endpoint_slug).
        let Some(task) = store
            .try_create_task_idempotent(
                &slug,
                &invocation.room_id,
                &invocation.thread_key,
                &invocation.event_id,
                &invocation.room_agent_id,
                &invocation.sender_device_id,
                &invocation.sender_display_name,
                sender_role_str,
                &invocation.raw_peer_message,
                "pending",
            )
            .map_err(|e| e.to_string())?
        else {
            debug!(
                "collab_dot_bridge: skipping duplicate event '{}' for endpoint '{}'",
                invocation.event_id, slug
            );
            return Ok(None);
        };
        drop(store);

        let room_name = self
            .manager
            .get_room_detail(&invocation.room_id, None, 1)
            .map(|d| d.summary.name)
            .unwrap_or_else(|_| invocation.room_id.clone());

        let preview: String = invocation
            .raw_peer_message
            .chars()
            .filter(|c| *c != '\0')
            .take(240)
            .collect();

        let effective_role = endpoint.role_preset.clone();
        let event_data = json!({
            "taskId": task.task_id,
            "endpointSlug": slug,
            "rolePreset": effective_role,
            "roomId": invocation.room_id,
            "roomName": room_name,
            "threadKey": invocation.thread_key,
            "eventId": invocation.event_id,
            "roomAgentId": invocation.room_agent_id,
            "senderDisplayName": invocation.sender_display_name,
            "senderRole": sender_role_str,
            "workspaceHint": endpoint.workspace_hint,
            "branchHint": endpoint.branch_hint,
            "hopCount": hops.hop_count,
            "maxHops": endpoint.max_hops,
            "messagePreview": preview,
            "nextAction": "Call collab_read_thread(task_id) to inspect fenced room messages, then reply via collab_post_reply(task_id, body_markdown, mention_targets?)."
        });

        let webhook_payload = if sub.protocol_mode.eq_ignore_ascii_case("mcp2") {
            json!({
                "eventId": task.task_id,
                "name": DOT_EVENT_MENTIONED,
                "timestamp": now,
                "data": event_data,
                "cursor": Value::Null
            })
        } else {
            json!({
                "type": "event",
                "eventType": DOT_EVENT_MENTIONED,
                "subscriptionId": sub.subscription_id,
                "deliveryId": task.task_id,
                "timestamp": now,
                "data": event_data
            })
        };

        let body_bytes = serde_json::to_vec(&webhook_payload)
            .map_err(|e| format!("failed to serialize webhook payload: {e}"))?;
        let effective_secret = sub
            .signing_secret
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&endpoint.signing_secret);
        let webhook_id = format!("msg_{}", task.task_id);
        let signature = compute_webhook_signature(effective_secret, now, &body_bytes);
        let std_signature =
            compute_standard_webhook_signature(effective_secret, &webhook_id, now, &body_bytes);

        let client = build_webhook_http_client(&sub.callback_url)?;
        let resp = client
            .post(&sub.callback_url)
            .header("Content-Type", "application/json")
            .header("webhook-id", &webhook_id)
            .header("webhook-timestamp", now.to_string())
            .header("webhook-signature", &std_signature)
            .header("X-MCP-Subscription-Id", &sub.subscription_id)
            .header("X-Flint-Event", DOT_EVENT_MENTIONED)
            .header("X-Flint-Delivery-Id", &task.task_id)
            .header("X-Flint-Timestamp", now.to_string())
            .header("X-Flint-Signature", &signature)
            .header("X-Flint-Signature-256", &signature)
            .body(body_bytes)
            .send()
            .await;

        let store = self.open_store()?;
        match resp {
            Ok(r) if r.status().is_success() => {
                let _ = store.update_task_progress(&task.task_id, "dispatched", "webhook delivered");
                let _ = store.update_subscription_status(&slug, DOT_EVENT_MENTIONED, "active", None);
                self.emit_host_event(
                    COLLAB_DOT_PROGRESS_EVENT,
                    json!({
                        "taskId": task.task_id,
                        "endpointSlug": slug,
                        "roomId": invocation.room_id,
                        "threadKey": invocation.thread_key,
                        "status": "dispatched",
                        "summary": "Webhook delivered to cloud Dot"
                    }),
                );
                // Async delivery: cloud Dot replies via `collab_post_reply` MCP tool.
                Ok(None)
            }
            Ok(r) => {
                let code = r.status().as_u16();
                let err_msg = format!("webhook callback returned HTTP {code}");
                let _ = store.update_task_progress(&task.task_id, "failed", &err_msg);
                let _ = store.update_subscription_status(
                    &slug,
                    DOT_EVENT_MENTIONED,
                    "active",
                    Some(&err_msg),
                );
                Err(format!("dot webhook delivery failed for '{slug}': HTTP {code}"))
            }
            Err(_) => {
                // Never log raw callback URL or secrets in error strings.
                let err_msg = "webhook callback transport error".to_string();
                let _ = store.update_task_progress(&task.task_id, "failed", &err_msg);
                let _ = store.update_subscription_status(
                    &slug,
                    DOT_EVENT_MENTIONED,
                    "active",
                    Some(&err_msg),
                );
                Err(format!("dot webhook delivery failed for '{slug}': network error"))
            }
        }
    }
}

/// Unified platform-agnostic invoker dispatching local assistants to `local_invoker`
/// and `engine_type == "dot_webhook"` assistants to [`DotBridgeService`].
pub struct DispatchingCollabInvoker {
    local_invoker: Arc<dyn CollabAgentInvoker>,
    dot_bridge: Arc<DotBridgeService>,
}

impl DispatchingCollabInvoker {
    pub fn new(
        local_invoker: Arc<dyn CollabAgentInvoker>,
        dot_bridge: Arc<DotBridgeService>,
    ) -> Self {
        Self {
            local_invoker,
            dot_bridge,
        }
    }
}

#[async_trait]
impl CollabAgentInvoker for DispatchingCollabInvoker {
    async fn invoke(&self, invocation: CollabAgentInvocation) -> Result<Option<String>, String> {
        if invocation
            .engine_type
            .eq_ignore_ascii_case(ENGINE_TYPE_DOT_WEBHOOK)
        {
            self.dot_bridge.dispatch_mention(invocation).await
        } else {
            self.local_invoker.invoke(invocation).await
        }
    }
}

// ============================================================================
// Built-in Axum MCP Streamable HTTP + Events Server (`/dot/{slug}/mcp`)
// ============================================================================

fn build_dot_router(state: Arc<DotBridgeService>) -> Router {
    Router::new()
        .route("/health", get(handle_health))
        .route(
            "/dot/{slug}/mcp",
            post(handle_mcp_post)
                .get(handle_mcp_get)
                .delete(handle_mcp_delete),
        )
        .with_state(state)
}

#[derive(Debug, Default, Deserialize)]
struct AuthQuery {
    token: Option<String>,
}

async fn handle_health(State(svc): State<Arc<DotBridgeService>>) -> impl IntoResponse {
    let count = svc
        .open_store()
        .and_then(|s| s.list_endpoints().map_err(|e| e.to_string()))
        .map(|v| v.len())
        .unwrap_or(0);
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "service": "flint-collab-dot-bridge",
            "endpointsCount": count
        })),
    )
}

fn authenticate_dot_request(
    svc: &DotBridgeService,
    slug: &str,
    headers: &HeaderMap,
    query: &AuthQuery,
) -> Result<DotEndpointRecord, Response> {
    let normalized = slug.trim().to_ascii_lowercase();
    if !MountedAgentInfo::validate_endpoint_slug(&normalized) {
        return Err(unauthorized_response());
    }
    let store = svc.open_store().map_err(|_| unauthorized_response())?;
    let Some(endpoint) = store
        .get_endpoint(&normalized)
        .ok()
        .flatten()
        .filter(|ep| ep.enabled)
    else {
        return Err(unauthorized_response());
    };

    let provided = extract_auth_token(headers, query);
    match provided {
        Some(tok) if constant_time_eq(tok.as_bytes(), endpoint.bearer_token.as_bytes()) => {
            Ok(endpoint)
        }
        _ => Err(unauthorized_response()),
    }
}

fn extract_auth_token(headers: &HeaderMap, query: &AuthQuery) -> Option<String> {
    if let Some(auth) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
        let trimmed = auth.trim();
        if let Some(rest) = trimmed
            .strip_prefix("Bearer ")
            .or_else(|| trimmed.strip_prefix("bearer "))
        {
            let tok = rest.trim();
            if !tok.is_empty() {
                return Some(tok.to_string());
            }
        }
    }
    if let Some(hdr) = headers
        .get("x-flint-dot-token")
        .and_then(|v| v.to_str().ok())
    {
        let tok = hdr.trim();
        if !tok.is_empty() {
            return Some(tok.to_string());
        }
    }
    query
        .token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn unauthorized_response() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        Json(json!({ "error": "unauthorized" })),
    )
        .into_response()
}

async fn handle_mcp_get(
    State(svc): State<Arc<DotBridgeService>>,
    AxumPath(slug): AxumPath<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> Response {
    let endpoint = match authenticate_dot_request(&svc, &slug, &headers, &query) {
        Ok(ep) => ep,
        Err(resp) => return resp,
    };
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "transport": "streamable-http",
            "endpointSlug": endpoint.endpoint_slug,
            "rolePreset": endpoint.role_preset,
            "events": [DOT_EVENT_MENTIONED]
        })),
    )
        .into_response()
}

async fn handle_mcp_delete(
    State(svc): State<Arc<DotBridgeService>>,
    AxumPath(slug): AxumPath<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> Response {
    if let Err(resp) = authenticate_dot_request(&svc, &slug, &headers, &query) {
        return resp;
    }
    (StatusCode::OK, Json(json!({ "ok": true }))).into_response()
}

#[derive(Debug, Deserialize)]
struct JsonRpcRequest {
    #[allow(dead_code)]
    jsonrpc: Option<String>,
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

fn rpc_ok(id: Value, result: Value) -> Response {
    (
        StatusCode::OK,
        Json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result
        })),
    )
        .into_response()
}

fn rpc_err(id: Value, code: i64, message: impl Into<String>) -> Response {
    (
        StatusCode::OK,
        Json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": code,
                "message": message.into()
            }
        })),
    )
        .into_response()
}

async fn handle_mcp_post(
    State(svc): State<Arc<DotBridgeService>>,
    AxumPath(slug): AxumPath<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    body: axum::body::Bytes,
) -> Response {
    let endpoint = match authenticate_dot_request(&svc, &slug, &headers, &query) {
        Ok(ep) => ep,
        Err(resp) => return resp,
    };

    let req: JsonRpcRequest = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(err) => return rpc_err(Value::Null, -32700, format!("parse error: {err}")),
    };
    let id = req.id.clone().unwrap_or(Value::Null);

    debug!(
        "collab_dot_bridge: endpoint '{}' MCP POST method='{}'",
        endpoint.endpoint_slug, req.method
    );

    match req.method.as_str() {
        "server/discover" => rpc_ok(id, mcp_server_discover()),
        "initialize" => {
            let requested = req
                .params
                .get("protocolVersion")
                .or_else(|| {
                    req.params
                        .get("_meta")
                        .and_then(|m| m.get("io.modelcontextprotocol/protocolVersion"))
                })
                .and_then(|v| v.as_str())
                .map(str::trim);
            let negotiated = match requested {
                Some("2025-03-26") => "2025-03-26",
                Some("2025-06-18") => "2025-06-18",
                Some("2025-11-25") => "2025-11-25",
                _ => "2026-07-28",
            };
            rpc_ok(
                id,
                json!({
                    "protocolVersion": negotiated,
                    "capabilities": {
                        "tools": { "listChanged": false },
                        "events": { "subscribe": true, "listChanged": false }
                    },
                    "serverInfo": {
                        "name": "flint-collab-dot-bridge",
                        "version": env!("CARGO_PKG_VERSION")
                    }
                }),
            )
        }
        "notifications/initialized" => (StatusCode::ACCEPTED, Json(json!({ "ok": true }))).into_response(),
        "ping" => rpc_ok(id, json!({})),
        "events/list" => rpc_ok(id, mcp_events_list()),
        "events/subscribe" => handle_events_subscribe(&svc, &endpoint, id, &req.params).await,
        "events/unsubscribe" => handle_events_unsubscribe(&svc, &endpoint, id, &req.params),
        "tools/list" => rpc_ok(id, mcp_tools_list()),
        "tools/call" => handle_tools_call(&svc, &endpoint, id, &req.params).await,
        other => rpc_err(id, -32601, format!("method not found: {other}")),
    }
}

fn mcp_server_discover() -> Value {
    json!({
        "resultType": "complete",
        "supportedVersions": ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"],
        "capabilities": {
            "tools": { "listChanged": false },
            "events": { "subscribe": true, "listChanged": false }
        },
        "serverInfo": {
            "name": "flint-collab-dot-bridge",
            "version": env!("CARGO_PKG_VERSION")
        },
        "_meta": {
            "io.modelcontextprotocol/serverInfo": {
                "name": "flint-collab-dot-bridge",
                "version": env!("CARGO_PKG_VERSION")
            }
        },
        "instructions": "Flint Collab Room MCP bridge for cloud Dot assistants. Subscribe to collab_room.mentioned (webhook delivery) to wake on room @mentions, then call collab_read_thread and collab_post_reply.",
        "ttlMs": 3_600_000,
        "cacheScope": "private"
    })
}

fn mcp_events_list() -> Value {
    json!({
        "events": [
            {
                "name": DOT_EVENT_MENTIONED,
                "eventType": DOT_EVENT_MENTIONED,
                "description": "Emitted when this mounted Dot assistant is @mentioned in a Flint Collab Room.",
                "delivery": ["webhook"],
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "roomId": {
                            "type": "string",
                            "description": "Optional Flint Collab Room ID filter; leave omitted to receive mentions from all rooms where this Dot is mounted."
                        }
                    },
                    "additionalProperties": false
                },
                "payloadSchema": {
                    "type": "object",
                    "properties": {
                        "taskId": { "type": "string" },
                        "endpointSlug": { "type": "string" },
                        "rolePreset": { "type": "string", "enum": ["builder", "reviewer", "general"] },
                        "roomId": { "type": "string" },
                        "roomName": { "type": "string" },
                        "threadKey": { "type": "string" },
                        "eventId": { "type": "string" },
                        "roomAgentId": { "type": "string" },
                        "senderDisplayName": { "type": "string" },
                        "senderRole": { "type": "string" },
                        "workspaceHint": { "type": "string" },
                        "branchHint": { "type": "string" },
                        "hopCount": { "type": "integer" },
                        "maxHops": { "type": "integer" },
                        "messagePreview": { "type": "string" }
                    },
                    "required": ["taskId", "endpointSlug", "roomId", "threadKey", "eventId"]
                }
            }
        ]
    })
}

fn extract_non_empty_str<'a>(obj: &'a serde_json::Map<String, Value>, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn extract_callback_url(params: &Value) -> Option<&str> {
    let delivery_url = params
        .get("delivery")
        .and_then(|v| v.as_object())
        .and_then(|d| {
            extract_non_empty_str(d, "url")
                .or_else(|| extract_non_empty_str(d, "webhookUrl"))
                .or_else(|| extract_non_empty_str(d, "webhook_url"))
                .or_else(|| extract_non_empty_str(d, "callbackUrl"))
                .or_else(|| extract_non_empty_str(d, "callback_url"))
        });
    if delivery_url.is_some() {
        return delivery_url;
    }
    params.as_object().and_then(|p| {
        extract_non_empty_str(p, "url")
            .or_else(|| extract_non_empty_str(p, "webhookUrl"))
            .or_else(|| extract_non_empty_str(p, "callbackUrl"))
            .or_else(|| extract_non_empty_str(p, "callback_url"))
    })
}

fn is_mcp2_subscription_request(params: &Value) -> bool {
    let has_delivery_obj = params.get("delivery").and_then(|v| v.as_object()).is_some();
    if has_delivery_obj {
        return true;
    }
    let has_name = params
        .as_object()
        .and_then(|p| extract_non_empty_str(p, "name"))
        .is_some();
    let has_event_type = params
        .as_object()
        .and_then(|p| extract_non_empty_str(p, "eventType"))
        .is_some();
    has_name && !has_event_type
}

async fn handle_events_subscribe(
    svc: &DotBridgeService,
    endpoint: &DotEndpointRecord,
    id: Value,
    params: &Value,
) -> Response {
    let event_type = params
        .as_object()
        .and_then(|p| {
            extract_non_empty_str(p, "name")
                .or_else(|| extract_non_empty_str(p, "eventType"))
                .or_else(|| extract_non_empty_str(p, "event_type"))
                .or_else(|| extract_non_empty_str(p, "event"))
        })
        .unwrap_or(DOT_EVENT_MENTIONED);

    if event_type != DOT_EVENT_MENTIONED {
        return rpc_err(
            id,
            -32602,
            format!("unsupported eventType '{event_type}': only '{DOT_EVENT_MENTIONED}' is supported"),
        );
    }

    let delivery_obj = params.get("delivery").and_then(|v| v.as_object());
    let is_mcp2 = is_mcp2_subscription_request(params);

    if let Some(delivery) = delivery_obj {
        if let Some(mode) = delivery.get("mode").and_then(|v| v.as_str()) {
            if !mode.trim().eq_ignore_ascii_case("webhook") {
                return rpc_err(
                    id,
                    -32602,
                    format!("unsupported delivery.mode '{mode}': only 'webhook' is supported"),
                );
            }
        }
    }

    // SEP-3415 MCP 2.0 (2026-07-28) sends the webhook endpoint in
    // `params.delivery.url`; older clients use `callbackUrl` (top-level or
    // nested). Accept every observed spelling, MCP 2.0 first.
    let Some(callback_url) = extract_callback_url(params) else {
        return rpc_err(
            id,
            -32602,
            "missing required parameter 'delivery.url' or 'callbackUrl'",
        );
    };

    if let Err(err) = validate_callback_url(callback_url) {
        return rpc_err(id, -32602, err);
    }

    let sub_signing_secret = delivery_obj
        .and_then(|d| extract_non_empty_str(d, "secret"))
        .or_else(|| params.as_object().and_then(|p| extract_non_empty_str(p, "secret")))
        .map(str::to_string);

    let room_filter = params
        .get("arguments")
        .and_then(|v| v.as_object())
        .and_then(|args| {
            extract_non_empty_str(args, "roomId").or_else(|| extract_non_empty_str(args, "room_id"))
        })
        .map(str::to_string);

    let subscription_id = params
        .as_object()
        .and_then(|p| {
            extract_non_empty_str(p, "id")
                .or_else(|| extract_non_empty_str(p, "subscriptionId"))
                .or_else(|| extract_non_empty_str(p, "subscription_id"))
        })
        .map(str::to_string)
        .unwrap_or_else(|| format!("sub_{}", uuid::Uuid::new_v4().simple()));

    let now = now_unix_secs();
    let refresh_before = params
        .get("refreshBefore")
        .and_then(parse_refresh_before)
        .or_else(|| params.get("refresh_before").and_then(parse_refresh_before))
        .filter(|&ts| chrono::DateTime::from_timestamp(ts, 0).is_some())
        .or_else(|| {
            params
                .get("ttlMs")
                .or_else(|| params.get("ttl_ms"))
                .and_then(|v| v.as_i64())
                .map(|ms| now + (ms / 1000).clamp(60, 30 * 86_400))
        })
        .or_else(|| is_mcp2.then_some(now + 86_400));

    // Outbound signed challenge verification against callbackUrl.
    let challenge = params
        .get("challenge")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("ch_{}", hex_encode(&random_bytes::<16>())));

    let effective_signing_secret = sub_signing_secret
        .as_deref()
        .unwrap_or(&endpoint.signing_secret);
    let protocol_mode = if is_mcp2 { "mcp2" } else { "legacy" };

    if let Err(err) = verify_callback_challenge(
        callback_url,
        effective_signing_secret,
        &endpoint.endpoint_slug,
        &subscription_id,
        event_type,
        &challenge,
        is_mcp2,
    )
    .await
    {
        if let Ok(store) = svc.open_store() {
            let _ = store.update_subscription_status(
                &endpoint.endpoint_slug,
                event_type,
                "error",
                Some(&err),
            );
        }
        return rpc_err(id, -32001, err);
    }

    let store = match svc.open_store() {
        Ok(s) => s,
        Err(err) => return rpc_err(id, -32603, err),
    };
    let status = match refresh_before {
        Some(rb) if rb <= now_unix_secs() => "expired",
        _ => "active",
    };
    let last_err = (status == "expired").then_some("subscription refreshBefore is already in the past");

    let rec = match store.upsert_subscription_full(
        &endpoint.endpoint_slug,
        event_type,
        callback_url,
        &subscription_id,
        refresh_before,
        status,
        last_err,
        sub_signing_secret.as_deref(),
        protocol_mode,
        room_filter.as_deref(),
    ) {
        Ok(r) => r,
        Err(err) => return rpc_err(id, -32603, err.to_string()),
    };

    svc.emit_host_event(
        COLLAB_DOT_BRIDGE_UPDATED_EVENT,
        json!({
            "endpointSlug": endpoint.endpoint_slug,
            "eventType": event_type,
            "subscriptionStatus": rec.status
        }),
    );

    let refresh_before_value = if is_mcp2 {
        rec.refresh_before
            .and_then(|ts| chrono::DateTime::from_timestamp(ts, 0))
            .map(|dt| Value::String(dt.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)))
            .unwrap_or(Value::Null)
    } else {
        rec.refresh_before.map(Value::from).unwrap_or(Value::Null)
    };

    if is_mcp2 {
        // SEP-3415 MCP 2.0 clients strict-schema-validate the result: exactly
        // {id, refreshBefore, cursor, truncated}; any extra field or a missing
        // key triggers an automatic events/unsubscribe rollback.
        return rpc_ok(
            id,
            json!({
                "id": rec.subscription_id,
                "refreshBefore": refresh_before_value,
                "cursor": Value::Null,
                "truncated": false
            }),
        );
    }

    rpc_ok(
        id,
        json!({
            "id": rec.subscription_id,
            "subscriptionId": rec.subscription_id,
            "name": rec.event_type,
            "eventType": rec.event_type,
            "status": rec.status,
            "verified": true,
            "challenge": challenge,
            "refreshBefore": refresh_before_value,
            "refreshBeforeUnix": rec.refresh_before
        }),
    )
}

fn handle_events_unsubscribe(
    svc: &DotBridgeService,
    endpoint: &DotEndpointRecord,
    id: Value,
    params: &Value,
) -> Response {
    // SEP-3415 MCP 2.0 unsubscribe carries only {name, delivery} (no id, no
    // eventType); Legacy clients send eventType/subscriptionId.
    let is_mcp2_style = is_mcp2_subscription_request(params);

    let sub_id = params.as_object().and_then(|p| {
        extract_non_empty_str(p, "id")
            .or_else(|| extract_non_empty_str(p, "subscriptionId"))
            .or_else(|| extract_non_empty_str(p, "subscription_id"))
    });

    let event_type = params
        .as_object()
        .and_then(|p| {
            extract_non_empty_str(p, "name")
                .or_else(|| extract_non_empty_str(p, "eventType"))
                .or_else(|| extract_non_empty_str(p, "event_type"))
                .or_else(|| extract_non_empty_str(p, "event"))
        })
        .unwrap_or(DOT_EVENT_MENTIONED);

    let callback_url = extract_callback_url(params);

    let store = match svc.open_store() {
        Ok(s) => s,
        Err(err) => return rpc_err(id, -32603, err),
    };
    let removed = if let Some(sid) = sub_id {
        match store.delete_subscription_by_id(&endpoint.endpoint_slug, sid) {
            Ok(v) => v,
            Err(err) => return rpc_err(id, -32603, err.to_string()),
        }
    } else if let Some(cb_url) = callback_url {
        match store.delete_subscription_by_callback_url(&endpoint.endpoint_slug, event_type, cb_url)
        {
            Ok(v) => v,
            Err(err) => return rpc_err(id, -32603, err.to_string()),
        }
    } else {
        match store.delete_subscription(&endpoint.endpoint_slug, event_type) {
            Ok(v) => v,
            Err(err) => return rpc_err(id, -32603, err.to_string()),
        }
    };
    if removed {
        svc.emit_host_event(
            COLLAB_DOT_BRIDGE_UPDATED_EVENT,
            json!({
                "endpointSlug": endpoint.endpoint_slug,
                "eventType": event_type,
                "unsubscribed": true
            }),
        );
    }
    if is_mcp2_style {
        // SEP-3415 MCP 2.0 clients strict-schema-validate an empty result.
        return rpc_ok(id, json!({}));
    }
    rpc_ok(
        id,
        json!({
            "unsubscribed": removed,
            "eventType": event_type
        }),
    )
}

fn mcp_tools_list() -> Value {
    json!({
        "tools": [
            {
                "name": "collab_read_thread",
                "description": "Read fenced room thread messages, role preset, workspace/branch hints, and available @mention targets for a dispatched task.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "task_id": { "type": "string", "description": "Task ID from the collab_room.mentioned webhook event." },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 }
                    },
                    "required": ["task_id"]
                }
            },
            {
                "name": "collab_post_reply",
                "description": "Post an E2EE reply to the Collab Room as this mounted Dot assistant, optionally @mentioning another Dot, local assistant, or human.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "task_id": { "type": "string" },
                        "body_markdown": { "type": "string" },
                        "mention_targets": {
                            "type": "array",
                            "items": { "type": "string" },
                            "description": "Optional list of target slugs, roomAgentIds, or display names (e.g. [\"dot2\"])."
                        }
                    },
                    "required": ["task_id", "body_markdown"]
                }
            },
            {
                "name": "collab_report_progress",
                "description": "Report intermediate task progress to Flint UI without posting a chat message to the room.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "task_id": { "type": "string" },
                        "status": { "type": "string" },
                        "summary": { "type": "string" }
                    },
                    "required": ["task_id", "status", "summary"]
                }
            },
            {
                "name": "collab_yield_human",
                "description": "Pause automation and ask a human to intervene when blocked, uncertain, or facing a high-risk decision.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "task_id": { "type": "string" },
                        "reason": { "type": "string" },
                        "questions": {
                            "type": "array",
                            "items": { "type": "string" }
                        }
                    },
                    "required": ["task_id", "reason"]
                }
            }
        ]
    })
}

async fn handle_tools_call(
    svc: &DotBridgeService,
    endpoint: &DotEndpointRecord,
    id: Value,
    params: &Value,
) -> Response {
    let Some(name) = params.get("name").and_then(|v| v.as_str()) else {
        return rpc_err(id, -32602, "missing tool name");
    };
    let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));

    let result = match name {
        "collab_read_thread" => tool_collab_read_thread(svc, endpoint, &args),
        "collab_post_reply" => tool_collab_post_reply(svc, endpoint, &args).await,
        "collab_report_progress" => tool_collab_report_progress(svc, endpoint, &args),
        "collab_yield_human" => tool_collab_yield_human(svc, endpoint, &args).await,
        other => Err(format!("unknown MCP tool '{other}'")),
    };

    match result {
        Ok(structured) => {
            let text = serde_json::to_string_pretty(&structured).unwrap_or_else(|_| "{}".into());
            rpc_ok(
                id,
                json!({
                    "content": [{ "type": "text", "text": text }],
                    "structuredContent": structured,
                    "isError": false
                }),
            )
        }
        Err(err) => rpc_ok(
            id,
            json!({
                "content": [{ "type": "text", "text": err }],
                "isError": true
            }),
        ),
    }
}

fn require_str_arg<'a>(args: &'a Value, primary: &str, alias: &str) -> Result<&'a str, String> {
    args.get(primary)
        .or_else(|| args.get(alias))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("missing required argument '{primary}'"))
}

fn tool_collab_read_thread(
    svc: &DotBridgeService,
    endpoint: &DotEndpointRecord,
    args: &Value,
) -> Result<Value, String> {
    let task_id = require_str_arg(args, "task_id", "taskId")?;
    let limit = args
        .get("limit")
        .and_then(|v| v.as_u64())
        .unwrap_or(20)
        .clamp(1, 100) as usize;

    let store = svc.open_store()?;
    let Some(task) = store.get_task(task_id).map_err(|e| e.to_string())? else {
        return Err(format!("task '{task_id}' not found"));
    };
    if task.endpoint_slug != endpoint.endpoint_slug {
        return Err("task does not belong to this authenticated Dot endpoint".to_string());
    }
    let hops = store
        .get_thread_hops(&task.room_id, &task.thread_key)
        .map_err(|e| e.to_string())?;
    let sub_rec = store
        .get_subscription(&endpoint.endpoint_slug, DOT_EVENT_MENTIONED)
        .ok()
        .flatten();
    let sub_url = sub_rec.as_ref().map(|s| s.callback_url.clone());
    let sub_secret = sub_rec.as_ref().and_then(|s| s.signing_secret.clone());
    drop(store);

    let thread_filter = (task.thread_key != "main").then_some(task.thread_key.as_str());
    let detail = svc
        .manager
        .get_room_detail(&task.room_id, thread_filter, limit)
        .map_err(|e| e.to_string())?;

    let member_names: HashMap<String, String> = detail
        .members
        .iter()
        .map(|m| (m.device_id.clone(), m.display_name.clone()))
        .collect();

    let mut messages = Vec::new();
    for item in &detail.timeline {
        let Some(chat) = item.payload.as_chat_message() else {
            continue;
        };
        let verified_name = chat
            .sender_display_name
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| member_names.get(&item.sender_device_id).map(String::as_str))
            .unwrap_or("Peer");
        let sanitized_body = scrub_dot_secrets(
            &chat.body_markdown,
            endpoint,
            sub_url.as_deref(),
            sub_secret.as_deref(),
            svc.manager.collab_root(),
        );
        let fenced = wrap_untrusted_peer_message(
            &task.room_id,
            &item.sender_device_id,
            verified_name,
            chat.sender_role,
            &sanitized_body,
        );
        messages.push(json!({
            "eventId": item.event_id,
            "hlc": item.hlc,
            "threadKey": item.thread_id.as_deref().unwrap_or("main"),
            "senderRole": chat.sender_role,
            "senderAgentId": chat.sender_agent_id,
            "senderDisplayName": verified_name,
            "fencedBody": fenced
        }));
    }

    // Available mention targets expose ONLY safe room identifiers (never URLs, tokens, or host paths).
    let mut targets = Vec::new();
    for member in &detail.members {
        if !member.active {
            continue;
        }
        for agent in &member.mounted_agents {
            if agent.room_agent_id == task.room_agent_id {
                continue;
            }
            targets.push(json!({
                "roomAgentId": agent.room_agent_id,
                "displayName": agent.display_name,
                "engineType": agent.engine_type,
                "rolePreset": agent.role_preset,
                "endpointSlug": agent.endpoint_slug
            }));
        }
    }

    Ok(json!({
        "taskId": task.task_id,
        "roomId": task.room_id,
        "roomName": detail.summary.name,
        "threadKey": task.thread_key,
        "triggerEventId": task.event_id,
        "endpointSlug": endpoint.endpoint_slug,
        "rolePreset": endpoint.role_preset,
        "workspaceHint": endpoint.workspace_hint,
        "branchHint": endpoint.branch_hint,
        "hopCount": hops.hop_count,
        "maxHops": endpoint.max_hops,
        "circuitTripped": hops.tripped,
        "availableMentionTargets": targets,
        "messages": messages
    }))
}

async fn tool_collab_post_reply(
    svc: &DotBridgeService,
    endpoint: &DotEndpointRecord,
    args: &Value,
) -> Result<Value, String> {
    let task_id = require_str_arg(args, "task_id", "taskId")?;
    let raw_body = require_str_arg(args, "body_markdown", "bodyMarkdown")?;
    if raw_body.len() > MAX_CHAT_BODY_BYTES {
        return Err(format!(
            "reply body exceeds maximum size of {MAX_CHAT_BODY_BYTES} bytes"
        ));
    }

    let raw_targets: Vec<String> = args
        .get("mention_targets")
        .or_else(|| args.get("mentionTargets"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| {
                    v.as_str()
                        .map(str::to_string)
                        .or_else(|| v.get("roomAgentId").and_then(|x| x.as_str()).map(str::to_string))
                        .or_else(|| v.get("endpointSlug").and_then(|x| x.as_str()).map(str::to_string))
                })
                .collect()
        })
        .unwrap_or_default();

    let mut store = svc.open_store()?;
    let Some(task) = store.get_task(task_id).map_err(|e| e.to_string())? else {
        return Err(format!("task '{task_id}' not found"));
    };
    if task.endpoint_slug != endpoint.endpoint_slug {
        return Err("task does not belong to this authenticated Dot endpoint".to_string());
    }
    let sub_rec = store
        .get_subscription(&endpoint.endpoint_slug, DOT_EVENT_MENTIONED)
        .ok()
        .flatten();
    let sub_url = sub_rec.as_ref().map(|s| s.callback_url.as_str());
    let sub_secret = sub_rec.as_ref().and_then(|s| s.signing_secret.as_deref());

    let clean_body = scrub_dot_secrets(
        raw_body,
        endpoint,
        sub_url,
        sub_secret,
        svc.manager.collab_root(),
    );

    let detail = svc
        .manager
        .get_room_detail(&task.room_id, None, 1)
        .map_err(|e| e.to_string())?;
    let (mut resolved_mentions, has_dot_target) =
        resolve_mention_targets(&detail.members, &task.room_agent_id, &raw_targets);

    let mut circuit_tripped = false;
    let mut current_hops = store
        .get_thread_hops(&task.room_id, &task.thread_key)
        .map_err(|e| e.to_string())?;

    if has_dot_target {
        match store
            .check_and_advance_hop(&task.room_id, &task.thread_key, endpoint.max_hops, None)
            .map_err(|e| e.to_string())?
        {
            HopAdvanceOutcome::Allowed(h) => {
                current_hops = h;
            }
            HopAdvanceOutcome::Tripped(h) => {
                circuit_tripped = true;
                current_hops = h;
                // Strip Dot targets so no downstream Webhook fires once circuit-breaker trips.
                resolved_mentions.retain(|m| {
                    !detail.members.iter().any(|mem| {
                        mem.mounted_agents
                            .iter()
                            .any(|a| a.room_agent_id == m.room_agent_id && a.is_dot_webhook())
                    })
                });
            }
        }
    }

    let thread_opt = (task.thread_key != "main").then(|| task.thread_key.clone());
    let is_owner_online = svc
        .runtime()
        .map(|rt| rt.is_owner_online())
        .unwrap_or(false);

    let (item, env, triggered) = svc
        .manager
        .post_agent_message_with_mentions(
            &task.room_id,
            &task.room_agent_id,
            thread_opt.clone(),
            clean_body.clone(),
            resolved_mentions.clone(),
            Some(task.event_id.clone()),
            is_owner_online,
        )
        .map_err(|e| e.to_string())?;

    // Stamp `last_counted_event_id` BEFORE waking local mention dispatch so downstream local Dot
    // dispatch knows this exact hop was already accounted for (zero race / zero double-count).
    if has_dot_target && !circuit_tripped {
        let _ = store.stamp_last_counted_event(&task.room_id, &task.thread_key, &item.event_id);
    }

    let final_status = if circuit_tripped { "tripped" } else { "replied" };
    let _ = store.record_task_reply(&task.task_id, final_status, &clean_body, &raw_targets);
    drop(store);

    if let Some(rt) = svc.runtime() {
        rt.publish_agent_message_and_dispatch(&task.room_id, &item, &env, !triggered.is_empty())
            .await;

        if circuit_tripped {
            let notice_body = format!(
                "已触达连续交接上限（{}/{}），已自动暂停云端 Dot 接力，请人类介入（发言或重置跳数后恢复）。",
                current_hops.hop_count, endpoint.max_hops
            );
            if let Ok((notice_item, notice_env, _)) = svc.manager.post_agent_message_with_mentions(
                &task.room_id,
                &task.room_agent_id,
                thread_opt,
                notice_body,
                Vec::new(),
                Some(item.event_id.clone()),
                is_owner_online,
            ) {
                rt.publish_agent_message_and_dispatch(&task.room_id, &notice_item, &notice_env, false)
                    .await;
            }
        }
    }

    svc.emit_host_event(
        COLLAB_DOT_PROGRESS_EVENT,
        json!({
            "taskId": task.task_id,
            "endpointSlug": endpoint.endpoint_slug,
            "roomId": task.room_id,
            "threadKey": task.thread_key,
            "status": final_status,
            "eventId": item.event_id,
            "circuitTripped": circuit_tripped
        }),
    );

    let resolved_ids: Vec<String> = resolved_mentions
        .iter()
        .map(|m| m.room_agent_id.clone())
        .collect();
    Ok(json!({
        "ok": true,
        "taskId": task.task_id,
        "eventId": item.event_id,
        "circuitTripped": circuit_tripped,
        "hopCount": current_hops.hop_count,
        "maxHops": endpoint.max_hops,
        "resolvedMentions": resolved_ids
    }))
}

fn tool_collab_report_progress(
    svc: &DotBridgeService,
    endpoint: &DotEndpointRecord,
    args: &Value,
) -> Result<Value, String> {
    let task_id = require_str_arg(args, "task_id", "taskId")?;
    let status = require_str_arg(args, "status", "status")?;
    let summary = require_str_arg(args, "summary", "summary")?;

    let store = svc.open_store()?;
    let Some(task) = store.get_task(task_id).map_err(|e| e.to_string())? else {
        return Err(format!("task '{task_id}' not found"));
    };
    if task.endpoint_slug != endpoint.endpoint_slug {
        return Err("task does not belong to this authenticated Dot endpoint".to_string());
    }
    let sub_rec = store
        .get_subscription(&endpoint.endpoint_slug, DOT_EVENT_MENTIONED)
        .ok()
        .flatten();
    let sub_url = sub_rec.as_ref().map(|s| s.callback_url.as_str());
    let sub_secret = sub_rec.as_ref().and_then(|s| s.signing_secret.as_deref());
    let safe_summary = scrub_dot_secrets(
        summary,
        endpoint,
        sub_url,
        sub_secret,
        svc.manager.collab_root(),
    );
    store
        .update_task_progress(&task.task_id, status, &safe_summary)
        .map_err(|e| e.to_string())?;

    svc.emit_host_event(
        COLLAB_DOT_PROGRESS_EVENT,
        json!({
            "taskId": task.task_id,
            "endpointSlug": endpoint.endpoint_slug,
            "roomId": task.room_id,
            "threadKey": task.thread_key,
            "status": status,
            "summary": safe_summary
        }),
    );

    Ok(json!({
        "ok": true,
        "taskId": task.task_id,
        "status": status,
        "summary": safe_summary
    }))
}

async fn tool_collab_yield_human(
    svc: &DotBridgeService,
    endpoint: &DotEndpointRecord,
    args: &Value,
) -> Result<Value, String> {
    let task_id = require_str_arg(args, "task_id", "taskId")?;
    let reason = require_str_arg(args, "reason", "reason")?;
    let questions: Vec<String> = args
        .get("questions")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string))
                .collect()
        })
        .unwrap_or_default();

    let store = svc.open_store()?;
    let Some(task) = store.get_task(task_id).map_err(|e| e.to_string())? else {
        return Err(format!("task '{task_id}' not found"));
    };
    if task.endpoint_slug != endpoint.endpoint_slug {
        return Err("task does not belong to this authenticated Dot endpoint".to_string());
    }
    let sub_rec = store
        .get_subscription(&endpoint.endpoint_slug, DOT_EVENT_MENTIONED)
        .ok()
        .flatten();
    let sub_url = sub_rec.as_ref().map(|s| s.callback_url.as_str());
    let sub_secret = sub_rec.as_ref().and_then(|s| s.signing_secret.as_deref());
    let safe_reason = scrub_dot_secrets(
        reason,
        endpoint,
        sub_url,
        sub_secret,
        svc.manager.collab_root(),
    );

    let mut body = format!("**请求人类介入（已暂停自动执行）**\n\n- 原因：{safe_reason}");
    if !questions.is_empty() {
        body.push_str("\n\n**待确认问题：**\n");
        for (idx, q) in questions.iter().enumerate() {
            let safe_q = scrub_dot_secrets(q, endpoint, sub_url, sub_secret, svc.manager.collab_root());
            body.push_str(&format!("{}. {safe_q}\n", idx + 1));
        }
    }

    store
        .update_task_progress(&task.task_id, "yielded", &safe_reason)
        .map_err(|e| e.to_string())?;
    drop(store);

    let thread_opt = (task.thread_key != "main").then(|| task.thread_key.clone());
    let is_owner_online = svc
        .runtime()
        .map(|rt| rt.is_owner_online())
        .unwrap_or(false);

    let (item, env, _) = svc
        .manager
        .post_agent_message_with_mentions(
            &task.room_id,
            &task.room_agent_id,
            thread_opt,
            body,
            Vec::new(),
            Some(task.event_id.clone()),
            is_owner_online,
        )
        .map_err(|e| e.to_string())?;

    if let Some(rt) = svc.runtime() {
        rt.publish_agent_message_and_dispatch(&task.room_id, &item, &env, false)
            .await;
    }

    svc.emit_host_event(
        COLLAB_DOT_PROGRESS_EVENT,
        json!({
            "taskId": task.task_id,
            "endpointSlug": endpoint.endpoint_slug,
            "roomId": task.room_id,
            "threadKey": task.thread_key,
            "status": "yielded",
            "summary": safe_reason,
            "eventId": item.event_id
        }),
    );

    Ok(json!({
        "ok": true,
        "taskId": task.task_id,
        "eventId": item.event_id,
        "status": "yielded"
    }))
}

// ============================================================================
// Helpers: URL validation, Challenge verification, Target resolution, Scrubbing
// ============================================================================

fn build_endpoint_view(
    ep: DotEndpointRecord,
    bound_port: u16,
    public_base_url: Option<&str>,
    subscription: Option<DotSubscriptionView>,
) -> DotEndpointView {
    let port = if bound_port == 0 {
        DEFAULT_DOT_BRIDGE_PORT
    } else {
        bound_port
    };
    let local_mcp_url = format!("http://127.0.0.1:{port}/dot/{}/mcp", ep.endpoint_slug);
    let public_mcp_url = public_base_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|base| format!("{}/dot/{}/mcp", base.trim_end_matches('/'), ep.endpoint_slug));
    DotEndpointView {
        endpoint: ep,
        local_mcp_url,
        public_mcp_url,
        subscription,
    }
}

fn validate_callback_url(raw: &str) -> Result<(), String> {
    let parsed = url::Url::parse(raw).map_err(|_| "invalid callbackUrl format".to_string())?;
    let host = parsed
        .host_str()
        .ok_or_else(|| "callbackUrl must contain a valid host".to_string())?;
    match parsed.scheme() {
        "https" => Ok(()),
        "http" if is_loopback_host(host) => Ok(()),
        "http" => Err(
            "callbackUrl must use https (plain http is only permitted for loopback testing)"
                .to_string(),
        ),
        other => Err(format!("unsupported callbackUrl scheme '{other}'")),
    }
}

fn is_loopback_host(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]")
}

fn build_webhook_http_client(target_url: &str) -> Result<reqwest::Client, String> {
    flint_host_paths::ensure_ring_crypto_provider();
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(15));
    if let Ok(parsed) = url::Url::parse(target_url) {
        if parsed.host_str().is_some_and(is_loopback_host) {
            builder = builder.no_proxy();
        }
    }
    builder
        .build()
        .map_err(|e| format!("failed to build webhook HTTP client: {e}"))
}

#[allow(clippy::too_many_arguments)]
async fn verify_callback_challenge(
    callback_url: &str,
    signing_secret: &str,
    endpoint_slug: &str,
    subscription_id: &str,
    event_type: &str,
    challenge: &str,
    is_mcp2: bool,
) -> Result<(), String> {
    let now = now_unix_secs();
    let payload = if is_mcp2 {
        json!({
            "type": "verification",
            "challenge": challenge
        })
    } else {
        json!({
            "type": "challenge",
            "event": "events/challenge",
            "eventType": event_type,
            "endpointSlug": endpoint_slug,
            "subscriptionId": subscription_id,
            "challenge": challenge,
            "timestamp": now
        })
    };
    let body_bytes =
        serde_json::to_vec(&payload).map_err(|e| format!("failed to serialize challenge: {e}"))?;
    let webhook_id = format!("msg_ch_{}", hex_encode(&random_bytes::<8>()));
    let sig = compute_webhook_signature(signing_secret, now, &body_bytes);
    let std_sig =
        compute_standard_webhook_signature(signing_secret, &webhook_id, now, &body_bytes);

    let client = build_webhook_http_client(callback_url)?;
    let resp = client
        .post(callback_url)
        .header("Content-Type", "application/json")
        .header("webhook-id", &webhook_id)
        .header("webhook-timestamp", now.to_string())
        .header("webhook-signature", &std_sig)
        .header("X-MCP-Subscription-Id", subscription_id)
        .header("X-Flint-Event", "events/challenge")
        .header("X-Flint-Timestamp", now.to_string())
        .header("X-Flint-Signature", &sig)
        .header("X-Flint-Signature-256", &sig)
        .body(body_bytes)
        .send()
        .await
        .map_err(|_| "callback challenge verification failed: transport error".to_string())?;

    if !resp.status().is_success() {
        return Err(format!(
            "callback challenge verification failed: HTTP {}",
            resp.status().as_u16()
        ));
    }
    let json_body: Value = resp
        .json()
        .await
        .map_err(|_| "callback challenge verification failed: invalid JSON response".to_string())?;
    let echoed = json_body
        .get("challenge")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if !constant_time_eq(echoed.as_bytes(), challenge.as_bytes()) {
        return Err("callback challenge verification failed: challenge mismatch".to_string());
    }
    Ok(())
}

fn resolve_mention_targets(
    members: &[crate::journal::MemberRecord],
    self_room_agent_id: &str,
    raw_targets: &[String],
) -> (Vec<MentionTarget>, bool) {
    let mut resolved = Vec::new();
    let mut has_dot_target = false;

    for raw in raw_targets {
        let needle = raw.trim().trim_start_matches('@').trim();
        if needle.is_empty() {
            continue;
        }
        let needle_lower = needle.to_ascii_lowercase();
        'outer: for member in members {
            if !member.active {
                continue;
            }
            for agent in &member.mounted_agents {
                if agent.room_agent_id == self_room_agent_id {
                    continue;
                }
                let matched = agent.room_agent_id.eq_ignore_ascii_case(needle)
                    || agent.assistant_id.eq_ignore_ascii_case(needle)
                    || agent.display_name.eq_ignore_ascii_case(needle)
                    || agent
                        .endpoint_slug
                        .as_deref()
                        .is_some_and(|s| s.eq_ignore_ascii_case(&needle_lower));
                if matched {
                    if !resolved
                        .iter()
                        .any(|m: &MentionTarget| m.room_agent_id == agent.room_agent_id)
                    {
                        if agent.is_dot_webhook() {
                            has_dot_target = true;
                        }
                        resolved.push(MentionTarget {
                            room_agent_id: agent.room_agent_id.clone(),
                            principal_id: Some(agent.principal_id.clone()),
                            display_name: Some(agent.display_name.clone()),
                        });
                    }
                    break 'outer;
                }
            }
        }
    }

    (resolved, has_dot_target)
}

fn scrub_dot_secrets(
    raw: &str,
    endpoint: &DotEndpointRecord,
    callback_url: Option<&str>,
    subscription_secret: Option<&str>,
    collab_root: &std::path::Path,
) -> String {
    let mut out = raw.replace('\0', "");
    for secret in [
        Some(endpoint.bearer_token.as_str()),
        Some(endpoint.signing_secret.as_str()),
        subscription_secret,
    ]
    .into_iter()
    .flatten()
    {
        if secret.len() >= 8 {
            out = out.replace(secret, "[redacted-secret]");
        }
    }
    if let Some(cb) = callback_url.filter(|s| s.len() >= 8) {
        out = out.replace(cb, "[redacted-callback-url]");
    }
    if let Some(root_str) = collab_root.to_str().filter(|s| s.len() >= 4) {
        out = out.replace(root_str, "[redacted-path]");
        let fwd = root_str.replace('\\', "/");
        if fwd != root_str {
            out = out.replace(&fwd, "[redacted-path]");
        }
    }
    out
}

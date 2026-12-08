//! Zero-Tauri Cross-Device Relay Bridge for `flint-daemon`.
//!
//! Ports the desktop `remote_connect_api` / `relay_routes` cross-device Relay
//! runtime onto [`openbitfun_core::service::remote_connect`] and
//! [`DaemonEventBus`], without any Tauri dependency and with graceful
//! offline / unauthenticated behavior so isolated sandboxes and unit tests
//! never crash or hang.
//!
//! Emits exact frontend event contracts:
//! - `session-record`
//! - `relay://session-gap`
//! - `relay://session-ready`
//! - `session-interaction-changed`
//! - `account://session-sync-error`
//! - `account://device-presence`
//! - `account://settings-applied`
//! - `account://login-state`
//! - `account://execute-on-device`

use crate::config::ConfigStore;
use crate::DaemonEventBus;
use openbitfun_core::service::remote_connect::account::{
    error_indicates_expired_token, DeviceInfo as RelayAccountDeviceInfo, RoutingIntent,
    DEVICE_KIND_DESKTOP,
};
use openbitfun_core::service::remote_connect::host_stream::{
    HostStreamHub, HostStreamNotifier, HOST_STREAM_CHANGED_EVENT,
};
use openbitfun_core::service::remote_connect::host_stream_subscriber::HostStreamSubscriber;
use openbitfun_core::service::remote_connect::relay_client::{
    DevicePresenceEntry, DeviceRoutingPriority, RelayEvent,
};
use openbitfun_core::service::remote_connect::remote_server::{RemoteCommand, RemoteResponse};
use openbitfun_core::service::remote_connect::{
    device, ensure_rustls_crypto_provider, handle_host_stream_command, session_store,
    AccountClient, AccountSession, ConnectionMethod, ConnectionResult, DeviceIdentity,
    RemoteConnectConfig, RemoteConnectService,
};
use openbitfun_events::AI_MODEL_CATALOG_UPDATED_EVENT;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, RwLock as StdRwLock};
use std::time::Duration;
use tokio::sync::{mpsc, watch, Mutex, RwLock};
use tokio::task::JoinHandle;
use uuid::Uuid;

// ============================================================================
// Event Constants & Wire Keys (1:1 with RemoteConnectAPI.ts / deviceSurfaceRouting.ts)
// ============================================================================

pub const SESSION_RECORD_EVENT: &str = "session-record";
pub const RELAY_SESSION_GAP_EVENT: &str = "relay://session-gap";
pub const RELAY_SESSION_READY_EVENT: &str = "relay://session-ready";
pub const SESSION_INTERACTION_CHANGED_EVENT: &str = "session-interaction-changed";
pub const ACCOUNT_SESSION_SYNC_ERROR_EVENT: &str = "account://session-sync-error";
pub const ACCOUNT_DEVICE_PRESENCE_EVENT: &str = "account://device-presence";
pub const ACCOUNT_SETTINGS_APPLIED_EVENT: &str = "account://settings-applied";
pub const ACCOUNT_LOGIN_STATE_EVENT: &str = "account://login-state";
pub const ACCOUNT_EXECUTE_ON_DEVICE_EVENT: &str = "account://execute-on-device";

pub const PEER_EVENT_SOURCE_KEY: &str = "__openbitfunSourceDeviceId";
pub const PEER_EVENT_WRAPPED_PAYLOAD_KEY: &str = "__openbitfunSourcePayload";

const ACCOUNT_DEVICE_RPC_DEFAULT_TIMEOUT_MS: u64 = 120_000;
const ACCOUNT_DEVICE_RPC_MIN_TIMEOUT_MS: u64 = 1_000;
const ACCOUNT_DEVICE_RPC_MAX_TIMEOUT_MS: u64 = 190_000;

// ============================================================================
// Tagging & Fanout Helpers
// ============================================================================

/// Tags a peer-originated event payload with `__openbitfunSourceDeviceId`,
/// wrapping non-object payloads identically to desktop `remote_connect_api.rs`.
pub fn tag_peer_event_source(payload: Value, source_device_id: &str) -> Value {
    let source = Value::String(source_device_id.to_string());
    match payload {
        Value::Object(mut map) => {
            map.insert(PEER_EVENT_SOURCE_KEY.to_string(), source);
            Value::Object(map)
        }
        other => {
            let mut map = Map::new();
            map.insert(PEER_EVENT_SOURCE_KEY.to_string(), source);
            map.insert(PEER_EVENT_WRAPPED_PAYLOAD_KEY.to_string(), other);
            Value::Object(map)
        }
    }
}

pub fn should_fanout_peer_ui_event(event: &str) -> bool {
    matches!(
        event,
        "terminal_event"
            | "file-system-changed"
            | "file-watch-status-changed"
            | "backend-event-mcpinteractionrequest"
            | "backend-event-acppermissionrequest"
            | "backend-event-toolexecutionprogress"
            | "backend-event-toolterminalready"
            | "backend-event-backgroundcommandlifecycle"
            | "backend-event-toolexecutionstarted"
            | "backend-event-toolexecutioncompleted"
            | "backend-event-toolexecutionerror"
            | "backend-event-toolawaitinguserinput"
            | "backend-event-toolcallconfirmation"
            | "permission://event"
            | "flint://item-updated"
            | "flint://worker-updated"
            | "flint://bg-job-updated"
            | "flint://turn-queue-updated"
            | "flint://super-agent-updated"
            | "flint://chief-alert"
            | AI_MODEL_CATALOG_UPDATED_EVENT
            | "workspace-catalog-changed"
            | "cron://jobs-changed"
            | SESSION_RECORD_EVENT
            | RELAY_SESSION_GAP_EVENT
            | RELAY_SESSION_READY_EVENT
            | SESSION_INTERACTION_CHANGED_EVENT
            | ACCOUNT_SETTINGS_APPLIED_EVENT
    )
}

pub fn clamp_device_rpc_timeout_ms(requested: Option<u64>) -> u64 {
    requested
        .unwrap_or(ACCOUNT_DEVICE_RPC_DEFAULT_TIMEOUT_MS)
        .clamp(
            ACCOUNT_DEVICE_RPC_MIN_TIMEOUT_MS,
            ACCOUNT_DEVICE_RPC_MAX_TIMEOUT_MS,
        )
}

// ============================================================================
// Internal State Types
// ============================================================================

#[derive(Clone)]
struct LiveAccountContext {
    session: AccountSession,
    relay_url: String,
    generation: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct RoutingOwner {
    account_generation: u64,
    account_token: String,
    service_connection_id: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct LiveRelaySnapshot {
    pub authenticated: bool,
    pub connected: bool,
    pub relay_url: Option<String>,
    pub user_id: Option<String>,
    pub authenticated_device_id: Option<String>,
    pub online_count: usize,
    pub active_subscriptions: usize,
    pub token_expired: bool,
}

struct DaemonHostStreamNotifier {
    tx: mpsc::UnboundedSender<(String, Value)>,
}

impl HostStreamNotifier for DaemonHostStreamNotifier {
    fn notify(&self, target_device_id: &str, payload: Value) {
        let _ = self.tx.send((target_device_id.to_owned(), payload));
    }
}

// ============================================================================
// DaemonRelayBridge
// ============================================================================

/// Zero-Tauri cross-device Relay runtime bridging
/// [`openbitfun_core::service::remote_connect`] to [`DaemonEventBus`].
pub struct DaemonRelayBridge {
    config_store: Arc<ConfigStore>,
    auto_restore: bool,
    events: Arc<StdRwLock<Option<DaemonEventBus>>>,

    service: Arc<RwLock<Option<RemoteConnectService>>>,
    account: Arc<RwLock<Option<LiveAccountContext>>>,
    generation: Arc<AtomicU64>,
    routing_intent: Arc<RoutingIntent>,
    token_expired: Arc<AtomicBool>,
    serves_device: Arc<AtomicBool>,

    routing_owner: Arc<RwLock<Option<RoutingOwner>>>,
    online_devices: Arc<RwLock<Vec<DevicePresenceEntry>>>,
    authenticated_device_id: Arc<RwLock<Option<String>>>,
    attached_controllers: Arc<Mutex<HashSet<String>>>,

    cancel_tx: watch::Sender<u64>,
    routing_task: Mutex<Option<JoinHandle<()>>>,
    notifier_task: Mutex<Option<JoinHandle<()>>>,
    restore_task: Mutex<Option<JoinHandle<()>>>,
    operation_lock: Mutex<()>,

    live_subscriptions: Arc<Mutex<HashMap<String, HostStreamSubscriber>>>,
}

impl DaemonRelayBridge {
    pub fn new(config_store: Arc<ConfigStore>, auto_restore: bool) -> Self {
        let (cancel_tx, _) = watch::channel(0u64);
        Self {
            config_store,
            auto_restore,
            events: Arc::new(StdRwLock::new(None)),
            service: Arc::new(RwLock::new(None)),
            account: Arc::new(RwLock::new(None)),
            generation: Arc::new(AtomicU64::new(1)),
            routing_intent: Arc::new(RoutingIntent::new()),
            token_expired: Arc::new(AtomicBool::new(false)),
            serves_device: Arc::new(AtomicBool::new(true)),
            routing_owner: Arc::new(RwLock::new(None)),
            online_devices: Arc::new(RwLock::new(Vec::new())),
            authenticated_device_id: Arc::new(RwLock::new(None)),
            attached_controllers: Arc::new(Mutex::new(HashSet::new())),
            cancel_tx,
            routing_task: Mutex::new(None),
            notifier_task: Mutex::new(None),
            restore_task: Mutex::new(None),
            operation_lock: Mutex::new(()),
            live_subscriptions: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Attaches the live [`DaemonEventBus`] and, when enabled in production
    /// daemon mode, spawns a non-blocking session restore attempt.
    pub fn start_with_events(self: &Arc<Self>, events: DaemonEventBus) {
        {
            let mut guard = self.events.write().unwrap_or_else(|p| p.into_inner());
            *guard = Some(events);
        }

        if !self.auto_restore
            || std::env::var("FLINT_DISABLE_RELAY_AUTO_RESTORE")
                .is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        {
            return;
        }

        let bridge = Arc::clone(self);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let task = handle.spawn(async move {
                bridge.try_restore_persisted_session().await;
            });
            if let Ok(mut slot) = self.restore_task.try_lock() {
                if let Some(prev) = slot.replace(task) {
                    prev.abort();
                }
            }
        }
    }

    pub fn attach_event_bus(&self, events: DaemonEventBus) {
        let mut guard = self.events.write().unwrap_or_else(|p| p.into_inner());
        *guard = Some(events);
    }

    fn emit(&self, event: &str, payload: Value) {
        let bus = self
            .events
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        if let Some(bus) = bus {
            bus.emit(event, payload);
        }
    }

    fn bump_generation(&self) -> u64 {
        self.generation.fetch_add(1, Ordering::AcqRel) + 1
    }

    fn current_generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    fn cancel_routing_epoch(&self) {
        self.cancel_tx
            .send_modify(|epoch| *epoch = epoch.wrapping_add(1));
    }

    // ------------------------------------------------------------------------
    // Structured Event Emitters (used by live runtime & verified by unit tests)
    // ------------------------------------------------------------------------

    pub fn emit_device_presence(&self, devices: &[DevicePresenceEntry], controller_only: bool) {
        self.emit(
            ACCOUNT_DEVICE_PRESENCE_EVENT,
            json!({
                "devices": devices,
                "controllerOnly": controller_only,
            }),
        );
    }

    pub fn emit_session_record(
        &self,
        source_device_id: &str,
        subscription_id: Option<&str>,
        record: Value,
    ) {
        let mut payload = tag_peer_event_source(record, source_device_id);
        if let Some(sub_id) = subscription_id {
            if let Some(obj) = payload.as_object_mut() {
                obj.insert(
                    "subscriptionId".to_string(),
                    Value::String(sub_id.to_string()),
                );
            }
        }
        self.emit(SESSION_RECORD_EVENT, payload);
    }

    pub fn emit_session_gap(
        &self,
        source_device_id: &str,
        session_id: &str,
        reason: &str,
        resync: bool,
    ) {
        let mut body = json!({
            "sessionId": session_id,
            "reason": reason,
        });
        if resync {
            body["resync"] = Value::Bool(true);
        }
        self.emit(
            RELAY_SESSION_GAP_EVENT,
            tag_peer_event_source(body, source_device_id),
        );
    }

    pub fn emit_session_interaction_changed(
        &self,
        source_device_id: &str,
        session_id: &str,
        user_questions_revision: u64,
    ) {
        let body = json!({
            "sessionId": session_id,
            "userQuestionsRevision": user_questions_revision,
        });
        self.emit(
            SESSION_INTERACTION_CHANGED_EVENT,
            tag_peer_event_source(body, source_device_id),
        );
    }

    pub fn emit_session_sync_error(
        &self,
        target_device_id: &str,
        session_id: &str,
        subscription_id: Option<&str>,
        message: &str,
        retrying: bool,
    ) {
        let mut payload = json!({
            "message": message,
            "sessionId": session_id,
            "targetDeviceId": target_device_id,
            "retrying": retrying,
        });
        if let Some(sub_id) = subscription_id {
            payload["subscriptionId"] = Value::String(sub_id.to_string());
        }
        self.emit(ACCOUNT_SESSION_SYNC_ERROR_EVENT, payload);
    }

    /// Applies synced account settings from cloud or a peer device into
    /// [`ConfigStore`] (or reloads from disk when `patch` is `None`) and emits
    /// `account://settings-applied` on [`DaemonEventBus`].
    pub async fn apply_remote_settings(
        &self,
        source_device_id: Option<&str>,
        patch: Option<Value>,
    ) -> Result<Value, String> {
        let bus = self
            .events
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
            .unwrap_or_else(|| DaemonEventBus::new(16));

        let mut applied_keys = Vec::new();
        if let Some(Value::Object(map)) = patch {
            for (dot_path, val) in map {
                if !dot_path.trim().is_empty() {
                    self.config_store.set_path(&dot_path, val, &bus).await?;
                    applied_keys.push(dot_path);
                }
            }
        } else {
            let _ = self.config_store.reload().await?;
        }

        let mut payload = json!({
            "applied": true,
            "keys": applied_keys,
        });
        if let Some(src) = source_device_id {
            payload = tag_peer_event_source(payload, src);
        }
        self.emit(ACCOUNT_SETTINGS_APPLIED_EVENT, payload.clone());
        Ok(payload)
    }

    /// Processes an incoming peer `DeviceEvent` (both from live WebSocket frames
    /// and unit tests), routing `account://settings-applied`, session stream
    /// events, and whitelisted peer UI events onto [`DaemonEventBus`].
    pub async fn handle_incoming_device_event(
        &self,
        source_device_id: &str,
        event: &str,
        payload: Value,
    ) {
        if event == ACCOUNT_SETTINGS_APPLIED_EVENT {
            let patch = payload
                .get("patch")
                .or_else(|| payload.get("settings"))
                .cloned();
            if let Err(err) = self
                .apply_remote_settings(Some(source_device_id), patch)
                .await
            {
                log::warn!("Failed to apply remote settings from {source_device_id}: {err}");
                // Still notify frontend listener so it reloads config cache.
                self.emit(
                    ACCOUNT_SETTINGS_APPLIED_EVENT,
                    tag_peer_event_source(payload, source_device_id),
                );
            }
            return;
        }

        if should_fanout_peer_ui_event(event) || self.serves_device.load(Ordering::Acquire) {
            self.emit(event, tag_peer_event_source(payload, source_device_id));
        }
    }

    /// Updates cached presence and emits `account://device-presence` (used by
    /// the live Relay event loop and unit tests).
    pub async fn update_presence(&self, devices: Vec<DevicePresenceEntry>) {
        let controller_only = !self.serves_device.load(Ordering::Acquire);
        *self.online_devices.write().await = devices.clone();
        if let Some(hub) = self.host_stream_hub().await {
            let ids: Vec<String> = devices.iter().map(|d| d.device_id.clone()).collect();
            hub.retain_online(&ids);
        }
        {
            let online_set: HashSet<&str> = devices.iter().map(|d| d.device_id.as_str()).collect();
            self.attached_controllers
                .lock()
                .await
                .retain(|id| online_set.contains(id.as_str()));
        }
        self.emit_device_presence(&devices, controller_only);
    }

    // ------------------------------------------------------------------------
    // Live Account & Relay Transport Lifecycle
    // ------------------------------------------------------------------------

    async fn ensure_service(&self) -> Result<(), String> {
        ensure_rustls_crypto_provider();
        let mut guard = self.service.write().await;
        if guard.is_none() {
            let svc = RemoteConnectService::new(RemoteConnectConfig::default())
                .map_err(|err| format!("Failed to initialize RemoteConnectService: {err}"))?;
            *guard = Some(svc);
        }
        Ok(())
    }

    async fn host_stream_hub(&self) -> Option<Arc<HostStreamHub>> {
        let guard = self.service.read().await;
        match guard.as_ref() {
            Some(svc) => svc.host_stream_hub().await,
            None => None,
        }
    }

    pub async fn is_authenticated(&self) -> bool {
        self.account.read().await.is_some()
    }

    pub async fn is_connected(&self) -> bool {
        let guard = self.service.read().await;
        match guard.as_ref() {
            Some(svc) => svc.is_device_connected().await,
            None => false,
        }
    }

    pub fn is_token_expired(&self) -> bool {
        self.token_expired.load(Ordering::Acquire)
    }

    pub async fn snapshot(&self) -> LiveRelaySnapshot {
        let acct = self.account.read().await.clone();
        let connected = self.is_connected().await;
        let online_count = self.online_devices.read().await.len();
        let active_subscriptions = self.live_subscriptions.lock().await.len();
        let authenticated_device_id = self.authenticated_device_id.read().await.clone();
        LiveRelaySnapshot {
            authenticated: acct.is_some(),
            connected,
            relay_url: acct.as_ref().map(|a| a.relay_url.clone()),
            user_id: acct.as_ref().map(|a| a.session.user_id.clone()),
            authenticated_device_id,
            online_count,
            active_subscriptions,
            token_expired: self.is_token_expired(),
        }
    }

    pub async fn set_remote_control_allowed(&self, allowed: bool) {
        self.serves_device.store(allowed, Ordering::Release);
        let _ = device::set_remote_control_allowed(allowed);
    }

    pub async fn try_restore_persisted_session(self: &Arc<Self>) -> bool {
        ensure_rustls_crypto_provider();
        let loaded = match session_store::load_session() {
            Ok(Some(tuple)) => tuple,
            Ok(None) => return false,
            Err(err) => {
                log::debug!("No persisted relay session restored: {err}");
                return false;
            }
        };
        let (token, user_id, master_key, relay_url) = loaded;
        let session = AccountSession::new(token, user_id.clone(), master_key);
        let generation = self.bump_generation();
        *self.account.write().await = Some(LiveAccountContext {
            session,
            relay_url: relay_url.clone(),
            generation,
        });
        self.token_expired.store(false, Ordering::Release);
        self.emit(
            ACCOUNT_LOGIN_STATE_EVENT,
            json!({ "logged_in": true, "user_id": user_id, "relay_url": relay_url }),
        );
        if let Err(err) = self.connect_devices().await {
            log::debug!("Restored relay session could not connect immediately (offline?): {err}");
        }
        true
    }

    /// Attempts live Relay authentication via the shared GitHub identity.
    pub async fn login_live(self: &Arc<Self>, relay_url: Option<String>) -> Result<String, String> {
        let _op = self.operation_lock.lock().await;
        ensure_rustls_crypto_provider();
        let target_relay = relay_url
            .filter(|u| !u.trim().is_empty())
            .unwrap_or_else(|| RemoteConnectConfig::default().openbitfun_server_url);
        let identity =
            DeviceIdentity::from_current_machine().map_err(|e| format!("detect device: {e}"))?;
        let client = AccountClient::new();
        let (session, profile) = client
            .login_with_identity(&target_relay, &identity, DEVICE_KIND_DESKTOP)
            .await
            .map_err(|e| format!("{e}"))?;

        let previous_token = self
            .account
            .read()
            .await
            .as_ref()
            .map(|c| c.session.token.clone());

        self.stop_routing_inner().await;

        let user_id = session.user_id.clone();
        let generation = self.bump_generation();
        *self.account.write().await = Some(LiveAccountContext {
            session: session.clone(),
            relay_url: target_relay.clone(),
            generation,
        });
        self.token_expired.store(false, Ordering::Release);
        session_store::save_credential_hint(&profile.login, &target_relay);
        if let Err(err) = session_store::save_issued_session(
            &session,
            &target_relay,
            Some(identity.device_id.as_str()),
            previous_token.as_deref(),
        )
        .await
        {
            log::warn!("Failed to persist relay account session: {err}");
        }

        self.emit(
            ACCOUNT_LOGIN_STATE_EVENT,
            json!({ "logged_in": true, "user_id": user_id, "relay_url": target_relay }),
        );
        Ok(user_id)
    }

    /// Connects the authenticated device-routing WebSocket to the Relay and
    /// spawns the background event consumer loop.
    pub async fn connect_devices(self: &Arc<Self>) -> Result<Vec<DevicePresenceEntry>, String> {
        let _op = self.operation_lock.lock().await;
        self.ensure_service().await?;

        let ctx = self
            .account
            .read()
            .await
            .clone()
            .ok_or_else(|| "not logged in".to_string())?;

        self.routing_intent.request(ctx.generation);
        let serves = self.serves_device.load(Ordering::Acquire)
            && device::remote_control_allowed().unwrap_or(true);
        let identity =
            DeviceIdentity::from_current_machine().map_err(|e| format!("detect device: {e}"))?;

        // Reuse existing live socket if generation & token match and socket is active.
        if let Some(owner) = self.routing_owner.read().await.clone() {
            if owner.account_generation == ctx.generation
                && owner.account_token == ctx.session.token
                && self.is_connected().await
            {
                return Ok(self.online_devices.read().await.clone());
            }
        }

        self.stop_routing_inner().await;

        let (notify_tx, mut notify_rx) = mpsc::unbounded_channel::<(String, Value)>();
        let notifier: Arc<dyn HostStreamNotifier> =
            Arc::new(DaemonHostStreamNotifier { tx: notify_tx });

        let host_priority = serves.then_some(DeviceRoutingPriority::Primary);
        let (mut event_rx, auth_device_id, service_connection_id) = {
            let holder = self.service.read().await;
            let svc = holder
                .as_ref()
                .ok_or_else(|| "remote connect service not initialized".to_string())?;
            match svc
                .start_device_connection(
                    &ctx.relay_url,
                    &ctx.session,
                    &identity.device_name,
                    host_priority,
                    notifier,
                )
                .await
            {
                Ok(res) => res,
                Err(err) => {
                    let msg = err.to_string();
                    drop(holder);
                    if error_indicates_expired_token(&msg) {
                        self.handle_expired_token(ctx.generation, &ctx.session.token, &msg)
                            .await;
                    }
                    return Err(msg);
                }
            }
        };

        let owner = RoutingOwner {
            account_generation: ctx.generation,
            account_token: ctx.session.token.clone(),
            service_connection_id,
        };
        *self.routing_owner.write().await = Some(owner.clone());
        *self.authenticated_device_id.write().await = Some(auth_device_id.clone());
        let _ = session_store::record_authenticated_device(&ctx.session.token, &auth_device_id);

        if let Err(err) = AccountClient::new()
            .report_local_metadata(&ctx.relay_url, &ctx.session, &auth_device_id)
            .await
        {
            log::debug!("Failed to report local device metadata to relay: {err}");
        }

        // Spawn HostStream hint delivery worker.
        let notifier_bridge = Arc::clone(self);
        let notifier_owner = owner.clone();
        let notifier_ctx = ctx.clone();
        let mut notifier_cancel = self.cancel_tx.subscribe();
        let notifier_handle = tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    _ = notifier_cancel.changed() => break,
                    item = notify_rx.recv() => {
                        let Some((target_device_id, payload)) = item else { break; };
                        notifier_bridge
                            .send_peer_device_event(
                                &notifier_owner,
                                &notifier_ctx,
                                &target_device_id,
                                HOST_STREAM_CHANGED_EVENT,
                                payload,
                            )
                            .await;
                    }
                }
            }
        });
        *self.notifier_task.lock().await = Some(notifier_handle);

        // Spawn live Relay WebSocket event loop.
        let loop_bridge = Arc::clone(self);
        let loop_owner = owner.clone();
        let loop_ctx = ctx.clone();
        let mut loop_cancel = self.cancel_tx.subscribe();
        let routing_handle = tokio::spawn(async move {
            loop {
                let maybe_ev = tokio::select! {
                    biased;
                    _ = loop_cancel.changed() => None,
                    ev = event_rx.recv() => ev,
                };
                let Some(event) = maybe_ev else {
                    break;
                };
                if !loop_bridge.is_owner_current(&loop_owner).await {
                    break;
                }
                match event {
                    RelayEvent::AuthError { message } => {
                        log::warn!("Relay device routing auth error: {message}");
                        loop_bridge
                            .handle_expired_token(
                                loop_ctx.generation,
                                &loop_ctx.session.token,
                                &message,
                            )
                            .await;
                        break;
                    }
                    RelayEvent::DevicePresence { devices } => {
                        loop_bridge.update_presence(devices).await;
                    }
                    RelayEvent::DeviceMessageReceived {
                        source_device_id,
                        correlation_id,
                        encoding_offer,
                        encrypted_data,
                        nonce,
                    } => {
                        loop_bridge
                            .handle_encrypted_device_message(
                                &loop_owner,
                                &loop_ctx,
                                &source_device_id,
                                &correlation_id,
                                encoding_offer,
                                &encrypted_data,
                                &nonce,
                            )
                            .await;
                    }
                    RelayEvent::Disconnected => {
                        *loop_bridge.online_devices.write().await = Vec::new();
                        loop_bridge.emit_device_presence(&[], !serves);
                    }
                    RelayEvent::Reconnected => {
                        if let Ok(id) = DeviceIdentity::from_current_machine() {
                            let _ = AccountClient::new()
                                .report_local_metadata(
                                    &loop_ctx.relay_url,
                                    &loop_ctx.session,
                                    &id.device_id,
                                )
                                .await;
                        }
                    }
                    RelayEvent::AuthOk { .. }
                    | RelayEvent::Connected
                    | RelayEvent::Error { .. } => {}
                }
            }
        });
        *self.routing_task.lock().await = Some(routing_handle);

        Ok(self.online_devices.read().await.clone())
    }

    async fn is_owner_current(&self, owner: &RoutingOwner) -> bool {
        self.current_generation() == owner.account_generation
            && self
                .routing_owner
                .read()
                .await
                .as_ref()
                .is_some_and(|cur| cur == owner)
    }

    async fn handle_expired_token(&self, expected_generation: u64, token: &str, reason: &str) {
        let matches = self
            .account
            .read()
            .await
            .as_ref()
            .is_some_and(|c| c.generation == expected_generation && c.session.token == token);
        if !matches {
            return;
        }
        self.token_expired.store(true, Ordering::Release);
        self.bump_generation();
        self.stop_routing_inner().await;
        *self.account.write().await = None;
        let _ = session_store::clear_rejected_session(token);
        self.emit(
            ACCOUNT_LOGIN_STATE_EVENT,
            json!({ "logged_in": false, "reason": "session_expired" }),
        );
        self.emit_device_presence(&[], false);
        log::warn!("Invalidated daemon relay session after auth failure: {reason}");
    }

    async fn send_peer_device_event(
        &self,
        owner: &RoutingOwner,
        ctx: &LiveAccountContext,
        target_device_id: &str,
        event: &str,
        payload: Value,
    ) {
        if !self.is_owner_current(owner).await {
            return;
        }
        let Ok(envelope) = serde_json::to_string(&RemoteCommand::DeviceEvent {
            event: event.to_string(),
            payload,
        }) else {
            return;
        };
        let before_send = ctx.session.peer_message_guard();
        let Ok((encrypted_data, nonce, uses_zstd)) = ctx
            .session
            .encrypt_for_peer_with_encoding(&ctx.relay_url, target_device_id, &envelope)
            .await
        else {
            return;
        };
        let correlation_id = Uuid::new_v4().to_string();
        let holder = self.service.read().await;
        if let Some(svc) = holder.as_ref() {
            let _ = svc
                .send_device_message_if_connection_guarded(
                    owner.service_connection_id,
                    target_device_id,
                    &correlation_id,
                    &encrypted_data,
                    &nonce,
                    || before_send(uses_zstd),
                )
                .await;
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn handle_encrypted_device_message(
        self: &Arc<Self>,
        owner: &RoutingOwner,
        ctx: &LiveAccountContext,
        source_device_id: &str,
        correlation_id: &str,
        encoding_offer: openbitfun_core::service::remote_connect::relay_client::PeerEncodingOffer,
        encrypted_data: &str,
        nonce: &str,
    ) {
        let plaintext = match ctx
            .session
            .decrypt_peer_message(
                &ctx.relay_url,
                source_device_id,
                encrypted_data,
                nonce,
                encoding_offer,
            )
            .await
        {
            Ok(pt) => pt,
            Err(err) => {
                log::warn!("Failed to decrypt peer message from {source_device_id}: {err}");
                if !correlation_id.is_empty() {
                    self.send_rpc_error(
                        owner,
                        ctx,
                        source_device_id,
                        correlation_id,
                        false,
                        format!("failed to decrypt RPC request: {err}"),
                    )
                    .await;
                }
                return;
            }
        };

        let cmd: RemoteCommand = match serde_json::from_str(&plaintext) {
            Ok(c) => c,
            Err(err) => {
                log::warn!("Failed to parse RemoteCommand from {source_device_id}: {err}");
                if !correlation_id.is_empty() {
                    self.send_rpc_error(
                        owner,
                        ctx,
                        source_device_id,
                        correlation_id,
                        encoding_offer.accepts_zstd(),
                        format!("invalid RPC command: {err}"),
                    )
                    .await;
                }
                return;
            }
        };

        match cmd {
            RemoteCommand::DeviceEvent { event, payload } => {
                if ctx
                    .session
                    .deliver_device_event(source_device_id, &event, &payload)
                {
                    return;
                }
                self.handle_incoming_device_event(source_device_id, &event, payload)
                    .await;
            }
            RemoteCommand::ExecuteOnDevice {
                session_id,
                content,
                agent_type,
                workspace_path,
            } => {
                if !self.serves_device.load(Ordering::Acquire) {
                    return;
                }
                self.emit(
                    ACCOUNT_EXECUTE_ON_DEVICE_EVENT,
                    tag_peer_event_source(
                        json!({
                            "sessionId": session_id,
                            "content": content,
                            "agentType": agent_type,
                            "workspacePath": workspace_path,
                        }),
                        source_device_id,
                    ),
                );
            }
            other => {
                if !self.serves_device.load(Ordering::Acquire) {
                    return;
                }
                let hub = self.host_stream_hub().await;
                let resp = if let Some(stream_resp) =
                    handle_host_stream_command(hub.as_ref(), source_device_id, &other).await
                {
                    serde_json::to_value(stream_resp)
                        .unwrap_or_else(|e| json!({ "resp": "error", "message": e.to_string() }))
                } else {
                    self.execute_control_remote_command(&other, source_device_id)
                        .await
                };
                if !correlation_id.is_empty() {
                    self.send_rpc_envelope(
                        owner,
                        ctx,
                        source_device_id,
                        correlation_id,
                        encoding_offer.accepts_zstd(),
                        resp,
                    )
                    .await;
                }
            }
        }
    }

    async fn execute_control_remote_command(
        &self,
        cmd: &RemoteCommand,
        source_device_id: &str,
    ) -> Value {
        match cmd {
            RemoteCommand::HostInvoke { command, .. } => match command.as_str() {
                "peer_control_attach" => {
                    self.attached_controllers
                        .lock()
                        .await
                        .insert(source_device_id.to_string());
                    serde_json::to_value(RemoteResponse::HostInvokeResult {
                        ok: true,
                        value: Some(json!({ "attached": true })),
                        error: None,
                    })
                    .unwrap_or_else(|_| json!({ "resp": "error", "message": "serialize failed" }))
                }
                "peer_control_detach" => {
                    self.attached_controllers
                        .lock()
                        .await
                        .remove(source_device_id);
                    serde_json::to_value(RemoteResponse::HostInvokeResult {
                        ok: true,
                        value: Some(json!({ "detached": true })),
                        error: None,
                    })
                    .unwrap_or_else(|_| json!({ "resp": "error", "message": "serialize failed" }))
                }
                "peer_mode_ping" => {
                    let device_id = self
                        .authenticated_device_id
                        .read()
                        .await
                        .clone()
                        .unwrap_or_default();
                    serde_json::to_value(RemoteResponse::HostInvokeResult {
                        ok: true,
                        value: Some(json!({
                            "ok": true,
                            "peer": true,
                            "device_id": device_id,
                            "host_type": "desktop",
                            "host_ui_ready": true,
                        })),
                        error: None,
                    })
                    .unwrap_or_else(|_| json!({ "resp": "error", "message": "serialize failed" }))
                }
                other => serde_json::to_value(RemoteResponse::HostInvokeResult {
                    ok: false,
                    value: None,
                    error: Some(format!(
                        "Host command '{other}' is not supported over standalone daemon relay"
                    )),
                })
                .unwrap_or_else(|_| json!({ "resp": "error", "message": "serialize failed" })),
            },
            _ => json!({
                "resp": "error",
                "message": "Unsupported remote command on standalone daemon host"
            }),
        }
    }

    async fn send_rpc_envelope(
        &self,
        owner: &RoutingOwner,
        ctx: &LiveAccountContext,
        source_device_id: &str,
        correlation_id: &str,
        accepts_zstd: bool,
        resp_value: Value,
    ) {
        if !self.is_owner_current(owner).await {
            return;
        }
        let resp_json = match serde_json::to_string(&resp_value) {
            Ok(s) => s,
            Err(err) => json!({ "resp": "error", "message": err.to_string() }).to_string(),
        };
        let Ok((enc, nonce)) = ctx
            .session
            .encrypt_reply(&ctx.relay_url, source_device_id, &resp_json, accepts_zstd)
            .await
        else {
            return;
        };
        let holder = self.service.read().await;
        if let Some(svc) = holder.as_ref() {
            let _ = svc
                .send_device_message_if_connection_guarded(
                    owner.service_connection_id,
                    source_device_id,
                    correlation_id,
                    &enc,
                    &nonce,
                    || Ok(()),
                )
                .await;
        }
    }

    async fn send_rpc_error(
        &self,
        owner: &RoutingOwner,
        ctx: &LiveAccountContext,
        source_device_id: &str,
        correlation_id: &str,
        accepts_zstd: bool,
        message: String,
    ) {
        self.send_rpc_envelope(
            owner,
            ctx,
            source_device_id,
            correlation_id,
            accepts_zstd,
            json!({ "resp": "error", "message": message }),
        )
        .await;
    }

    // ------------------------------------------------------------------------
    // Live Account RPC & Session Stream Subscription Operations
    // ------------------------------------------------------------------------

    pub async fn start_official_invitation(
        self: &Arc<Self>,
    ) -> Result<Option<ConnectionResult>, String> {
        if !self.is_authenticated().await {
            return Ok(None);
        }
        self.ensure_service().await?;
        let relay_url = {
            let holder = self.service.read().await;
            holder
                .as_ref()
                .ok_or("remote connect service not initialized")?
                .prepare_relay(&ConnectionMethod::OpenBitFunServer)
                .await
                .map_err(|e| e.to_string())?
        };
        let _ = relay_url;
        self.connect_devices().await?;
        let holder = self.service.read().await;
        let result = holder
            .as_ref()
            .ok_or("remote connect service not initialized")?
            .start(ConnectionMethod::OpenBitFunServer)
            .await
            .map_err(|e| format!("start remote connect: {e}"))?;
        Ok(Some(result))
    }

    pub async fn online_devices_if_live(&self) -> Option<Vec<DevicePresenceEntry>> {
        if self.account.read().await.is_some() {
            Some(self.online_devices.read().await.clone())
        } else {
            None
        }
    }

    pub async fn list_devices_if_live(
        &self,
    ) -> Result<Option<Vec<RelayAccountDeviceInfo>>, String> {
        let Some(ctx) = self.account.read().await.clone() else {
            return Ok(None);
        };
        match AccountClient::new()
            .list_devices(&ctx.relay_url, &ctx.session)
            .await
        {
            Ok(list) => Ok(Some(list)),
            Err(err) => {
                let msg = err.to_string();
                if error_indicates_expired_token(&msg) {
                    self.handle_expired_token(ctx.generation, &ctx.session.token, &msg)
                        .await;
                }
                Err(msg)
            }
        }
    }

    pub async fn update_device_alias_if_live(
        &self,
        device_id: &str,
        alias: Option<&str>,
    ) -> Result<bool, String> {
        let Some(ctx) = self.account.read().await.clone() else {
            return Ok(false);
        };
        AccountClient::new()
            .update_device_alias(&ctx.relay_url, &ctx.session, device_id, alias)
            .await
            .map_err(|e| e.to_string())?;
        Ok(true)
    }

    pub async fn relay_capabilities_if_live(&self) -> Result<Option<Vec<String>>, String> {
        let Some(ctx) = self.account.read().await.clone() else {
            return Ok(None);
        };
        let caps = AccountClient::new()
            .relay_capabilities(&ctx.relay_url)
            .await
            .map_err(|e| e.to_string())?;
        Ok(Some(caps))
    }

    pub async fn delete_device_if_live(&self, target_device_id: &str) -> Result<bool, String> {
        let Some(ctx) = self.account.read().await.clone() else {
            return Ok(false);
        };
        if let Err(err) = AccountClient::new()
            .delete_device(&ctx.relay_url, &ctx.session, target_device_id)
            .await
        {
            let msg = err.to_string();
            if error_indicates_expired_token(&msg) {
                self.handle_expired_token(ctx.generation, &ctx.session.token, &msg)
                    .await;
            }
            return Err(msg);
        }
        let is_self = self
            .authenticated_device_id
            .read()
            .await
            .as_deref()
            == Some(target_device_id);
        if is_self {
            self.logout_local_only(false).await;
        }
        Ok(true)
    }

    pub async fn device_rpc_if_live(
        &self,
        target_device_id: &str,
        command_json: &str,
        timeout_ms: Option<u64>,
    ) -> Result<Option<String>, String> {
        let Some(ctx) = self.account.read().await.clone() else {
            return Ok(None);
        };
        let timeout_ms = clamp_device_rpc_timeout_ms(timeout_ms);
        let timeout = Duration::from_millis(timeout_ms);
        let resp = tokio::time::timeout(
            timeout + Duration::from_secs(5),
            AccountClient::new().device_rpc_with_timeout(
                &ctx.relay_url,
                &ctx.session,
                target_device_id,
                command_json,
                timeout,
            ),
        )
        .await
        .map_err(|_| format!("device RPC timed out after {timeout_ms}ms"))?
        .map_err(|err| err.to_string())?;
        Ok(Some(resp))
    }

    pub async fn execute_on_device_if_live(
        &self,
        target_device_id: &str,
        session_id: Option<String>,
        content: String,
        agent_type: Option<String>,
        workspace_path: Option<String>,
    ) -> Result<bool, String> {
        let Some(ctx) = self.account.read().await.clone() else {
            return Ok(false);
        };
        let cmd = RemoteCommand::ExecuteOnDevice {
            session_id,
            content,
            agent_type,
            workspace_path,
        };
        let plaintext = serde_json::to_string(&cmd).map_err(|e| e.to_string())?;
        let (encrypted, nonce) = ctx
            .session
            .encrypt_for_peer(&ctx.relay_url, target_device_id, &plaintext)
            .await
            .map_err(|e| format!("encrypt ExecuteOnDevice: {e}"))?;
        let correlation_id = Uuid::new_v4().to_string();
        let holder = self.service.read().await;
        let svc = holder
            .as_ref()
            .ok_or_else(|| "remote connect service not initialized".to_string())?;
        svc.send_device_message(target_device_id, &correlation_id, &encrypted, &nonce)
            .await
            .map_err(|e| format!("send ExecuteOnDevice: {e}"))?;
        Ok(true)
    }

    /// Starts a live `HostStreamSubscriber` when authenticated, forwarding
    /// `session-record`, `relay://session-gap`, `session-interaction-changed`,
    /// `relay://session-ready`, and `account://session-sync-error` to
    /// [`DaemonEventBus`]. Returns `Ok(None)` when unauthenticated so callers
    /// can cleanly fall back to offline mode.
    pub async fn subscribe_session_if_live(
        self: &Arc<Self>,
        target_device_id: String,
        session_id: String,
        events: DaemonEventBus,
    ) -> Result<Option<String>, String> {
        self.attach_event_bus(events);
        let Some(ctx) = self.account.read().await.clone() else {
            return Ok(None);
        };
        let generation = ctx.generation;
        let sub_id = format!("sub-{}", Uuid::new_v4().simple());

        let emit_bridge = Arc::clone(self);
        let emit_source = target_device_id.clone();
        let emit_sub_id = sub_id.clone();

        let err_bridge = Arc::clone(self);
        let err_source = target_device_id.clone();
        let err_session = session_id.clone();
        let err_sub_id = sub_id.clone();

        let subscriber = HostStreamSubscriber::start(
            ctx.session,
            ctx.relay_url,
            target_device_id,
            session_id,
            Arc::new(move |event| {
                if emit_bridge.current_generation() != generation {
                    anyhow::bail!("account subscription retired");
                }
                let mut payload = tag_peer_event_source(event.payload, &emit_source);
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert(
                        "subscriptionId".to_string(),
                        Value::String(emit_sub_id.clone()),
                    );
                }
                emit_bridge.emit(&event.event, payload);
                Ok(())
            }),
            Arc::new(move |error| {
                if err_bridge.current_generation() == generation {
                    err_bridge.emit_session_sync_error(
                        &err_source,
                        &err_session,
                        Some(&err_sub_id),
                        &error,
                        true,
                    );
                }
            }),
        )
        .await
        .map_err(|err| err.to_string())?;

        if self.current_generation() != generation {
            return Err("account context changed".to_string());
        }
        self.live_subscriptions
            .lock()
            .await
            .insert(sub_id.clone(), subscriber);
        Ok(Some(sub_id))
    }

    pub async fn load_older_session_if_live(&self, subscription_id: &str) -> Result<bool, String> {
        let load_fut = {
            let guard = self.live_subscriptions.lock().await;
            guard.get(subscription_id).map(|sub| sub.load_older())
        };
        let Some(fut) = load_fut else {
            return Ok(false);
        };
        fut.await.map_err(|err| err.to_string())?;
        Ok(true)
    }

    pub async fn unsubscribe_session_if_live(&self, subscription_id: &str) -> bool {
        self.live_subscriptions
            .lock()
            .await
            .remove(subscription_id)
            .is_some()
    }

    // ------------------------------------------------------------------------
    // Teardown & Shutdown
    // ------------------------------------------------------------------------

    async fn stop_routing_inner(&self) {
        self.routing_intent.cancel();
        self.cancel_routing_epoch();
        self.live_subscriptions.lock().await.clear();

        if let Some(handle) = self.routing_task.lock().await.take() {
            handle.abort();
        }
        if let Some(handle) = self.notifier_task.lock().await.take() {
            handle.abort();
        }
        *self.routing_owner.write().await = None;
        *self.authenticated_device_id.write().await = None;
        *self.online_devices.write().await = Vec::new();
        self.attached_controllers.lock().await.clear();

        if let Some(svc) = self.service.read().await.as_ref() {
            svc.stop_device_connection().await;
        }
    }

    pub async fn stop_relay(&self) {
        self.stop_routing_inner().await;
        if let Some(svc) = self.service.read().await.as_ref() {
            svc.stop_relay().await;
        }
        self.emit_device_presence(&[], false);
    }

    pub async fn logout_local_only(&self, revoke_token: bool) {
        self.bump_generation();
        self.stop_routing_inner().await;
        let active = self
            .account
            .write()
            .await
            .take()
            .map(|c| (c.session, c.relay_url));
        session_store::logout_session(active, revoke_token).await;
        self.token_expired.store(false, Ordering::Release);
        self.emit(ACCOUNT_LOGIN_STATE_EVENT, json!({ "logged_in": false }));
        self.emit_device_presence(&[], false);
    }

    /// Cleanly terminates all Relay background tasks, WebSocket connections,
    /// and active `HostStreamSubscriber` leases on daemon shutdown.
    pub async fn shutdown(&self) {
        if let Some(handle) = self.restore_task.lock().await.take() {
            handle.abort();
        }
        self.stop_routing_inner().await;
        if let Some(svc) = self.service.read().await.as_ref() {
            svc.stop_all().await;
        }
    }
}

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

use crate::config::{unwrap_request, ConfigStore};
use crate::kernel::{DaemonKernelManager, DaemonPermissionBroker};
use crate::DaemonEventBus;
use openbitfun_core::service::remote_connect::account::{
    persisted_relay_requires_migration, validate_authenticated_relay_url,
    DeviceInfo as RelayAccountDeviceInfo, RelayUnauthorized, DEVICE_KIND_DESKTOP,
};
use openbitfun_core::service::remote_connect::host_stream::{
    HostStreamHub, HostStreamNotifier, HOST_CATALOG_ID, HOST_STREAM_CHANGED_EVENT,
};
use openbitfun_core::service::remote_connect::host_stream_subscriber::HostStreamSubscriber;
use openbitfun_core::service::remote_connect::relay_client::{
    DevicePresenceEntry, DeviceRoutingPriority, RelayEvent,
};
use openbitfun_core::service::remote_connect::remote_server::{RemoteCommand, RemoteResponse};
use openbitfun_core::service::remote_connect::{
    device, ensure_rustls_crypto_provider, handle_host_stream_command_with_source, session_store,
    AccountClient, AccountSession, ConnectionMethod, ConnectionResult, DeviceIdentity,
    RemoteConnectConfig, RemoteConnectService, SessionHistorySource,
};
use openbitfun_events::AI_MODEL_CATALOG_UPDATED_EVENT;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, RwLock as StdRwLock, Weak};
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

fn tag_stream_delivery(
    stream: &str,
    event: &str,
    payload: Value,
    device: &str,
    subscription: &str,
) -> Value {
    let mut tagged = tag_peer_event_source(payload, device);
    if let Some(body) = tagged.as_object_mut() {
        if stream == HOST_CATALOG_ID && event == SESSION_INTERACTION_CHANGED_EVENT {
            // This hint invalidates a mailbox, not a transcript subscription.
            // A session listener rejects the unrelated catalog lease ID. Keep
            // its source-device fence; a hint only asks it to reread authority.
            body.remove("subscriptionId");
        } else {
            body.insert("subscriptionId".into(), subscription.into());
        }
    }
    tagged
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

#[derive(Clone, PartialEq, Eq)]
struct RoutingOwner {
    account_generation: u64,
    account_token: String,
    service_connection_id: u64,
    serves_device: bool,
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
    native_mailbox: OnceLock<Weak<DaemonKernelManager>>,
    catalog: OnceLock<(Arc<crate::workspace::WorkspaceStore>, HashMap<String, crate::CommandHandler>)>,
    config_store: Arc<ConfigStore>,
    auto_restore: bool,
    events: Arc<StdRwLock<Option<DaemonEventBus>>>,

    service: Arc<RwLock<Option<RemoteConnectService>>>,
    account: Arc<RwLock<Option<LiveAccountContext>>>,
    generation: StdRwLock<u64>,
    token_expired: Arc<AtomicBool>,

    routing_owner: Arc<RwLock<Option<RoutingOwner>>>,
    online_devices: Arc<RwLock<Vec<DevicePresenceEntry>>>,
    authenticated_device_id: Arc<RwLock<Option<String>>>,
    attached_controllers: Arc<Mutex<HashSet<String>>>,

    cancel_tx: watch::Sender<u64>,
    routing_task: Mutex<Option<JoinHandle<()>>>,
    notifier_task: Mutex<Option<JoinHandle<()>>>,
    restore_task: Mutex<Option<JoinHandle<()>>>,
    operation_lock: Mutex<()>,

    // Covers the first read, before HostStreamSubscriber returns a worker
    // that can be installed in live_subscriptions.
    opening_readers: RwLock<()>,
    live_subscriptions: Arc<Mutex<HashMap<String, HostStreamSubscriber>>>,
}

// The identity-only command pack and the Relay pack are registered separately.
// Bind their common daemon bus to its actual bridge, not a process-wide
// "current account". Weak endpoints never keep a stopped host alive.
type BridgeBinding = (
    tokio::sync::broadcast::WeakSender<crate::HostEventEnvelope>,
    std::sync::Weak<DaemonRelayBridge>,
);
static BRIDGES: std::sync::Mutex<Vec<BridgeBinding>> = std::sync::Mutex::new(Vec::new());

/// Owned by one authenticated host routing loop, never by a desktop window.
struct NativePermissionFeed {
    hub: Arc<HostStreamHub>,
    broker: DaemonPermissionBroker,
    revisions: watch::Receiver<u64>,
    previous: BTreeSet<String>,
}

impl NativePermissionFeed {
    fn new(hub: Arc<HostStreamHub>, broker: &DaemonPermissionBroker) -> Self {
        Self {
            hub,
            revisions: broker.subscribe_revisions(), // subscribe before the first snapshot
            broker: broker.clone(),
            previous: BTreeSet::new(),
        }
    }

    async fn refresh(&mut self) {
        self.revisions.borrow_and_update();
        let (revision, current) = self.broker.pending_sessions_snapshot();
        match RemoteConnectService::publish_native_permission_snapshot(
            &self.hub,
            &self.previous,
            &current,
            revision,
        )
        .await
        {
            Ok(()) => self.previous = current,
            Err(error) => log::warn!("Unable to publish native permission revisions: {error}"),
        }
    }

    async fn changed(feed: &mut Option<Self>) {
        if let Some(feed) = feed {
            // The broker held by this feed keeps the sender alive.
            let _ = feed.revisions.changed().await;
        } else {
            std::future::pending::<()>().await;
        }
    }
}

impl DaemonRelayBridge {
    pub(crate) fn attach_catalog(&self, workspaces: Arc<crate::workspace::WorkspaceStore>, router: &crate::DaemonRouter) {
        use openbitfun_product_domains::remote_surface::{peer_host_verdict, PeerHostKind, PeerHostVerdict};
        let handlers = ["get_opened_workspaces", "get_recent_workspaces", "get_current_workspace", "list_persisted_sessions_page"]
            .into_iter()
            .filter(|cmd| matches!(peer_host_verdict(cmd, PeerHostKind::Desktop), PeerHostVerdict::Execute))
            .filter_map(|cmd| Some((cmd.to_owned(), router.handlers.get(cmd)?.clone())))
            .collect();
        let _ = self.catalog.set((workspaces, handlers));
    }

    async fn read_catalog(&self, command: &str, args: &Value) -> Result<Value, String> {
        let (workspaces, handlers) = self.catalog.get().ok_or("Peer catalog is unavailable")?;
        let handler = handlers.get(command).ok_or("Not an authorized catalog read")?;
        let args = if command == "list_persisted_sessions_page" {
            // Older peers send a path. Match it to this host's opened catalog;
            // never let the caller supply a storage root or a discovery request.
            let req = unwrap_request(args);
            let id = req["workspace_id"].as_str().or(req["workspaceId"].as_str());
            let path = req["workspace_path"].as_str().or(req["workspacePath"].as_str());
            let mut opened = workspaces.get_opened().await.into_iter().filter(|ws|
                id.map_or_else(|| Some(ws.root_path.as_str()) == path, |id| id == ws.id));
            let ws = opened.next().ok_or("Session catalog requires an opened workspace")?;
            if opened.next().is_some() { return Err("Ambiguous workspace; use its id".into()); }
            json!({"request":{"workspace_id": ws.id, "limit": req["limit"].as_u64().unwrap_or(50).clamp(1,100),
                "cursor": req["cursor"].as_str()}})
        } else { json!({}) };
        let events = self.events.read().unwrap_or_else(|p| p.into_inner()).clone().ok_or("Peer event bus unavailable")?;
        handler(args, events).await
    }

    pub(crate) fn attach_native_mailbox(&self, manager: Weak<DaemonKernelManager>) {
        self.native_mailbox.get_or_init(|| manager);
    }

    fn native_manager(&self) -> Option<Arc<DaemonKernelManager>> {
        self.native_mailbox.get().and_then(Weak::upgrade)
    }

    pub(crate) fn for_event_bus(events: &DaemonEventBus) -> Option<Arc<Self>> {
        let mut bindings = BRIDGES.lock().unwrap_or_else(|p| p.into_inner());
        bindings.retain(|(bus, owner)| bus.upgrade().is_some() && owner.strong_count() != 0);
        bindings.iter().find_map(|(bus, owner)| {
            bus.upgrade()?
                .same_channel(&events.sender)
                .then(|| owner.upgrade())
                .flatten()
        })
    }

    pub fn new(config_store: Arc<ConfigStore>, auto_restore: bool) -> Self {
        let (cancel_tx, _) = watch::channel(0u64);
        Self {
            native_mailbox: OnceLock::new(),
            catalog: OnceLock::new(),
            config_store,
            auto_restore,
            events: Arc::new(StdRwLock::new(None)),
            service: Arc::new(RwLock::new(None)),
            account: Arc::new(RwLock::new(None)),
            generation: StdRwLock::new(1),
            token_expired: Arc::new(AtomicBool::new(false)),
            routing_owner: Arc::new(RwLock::new(None)),
            online_devices: Arc::new(RwLock::new(Vec::new())),
            authenticated_device_id: Arc::new(RwLock::new(None)),
            attached_controllers: Arc::new(Mutex::new(HashSet::new())),
            cancel_tx,
            routing_task: Mutex::new(None),
            notifier_task: Mutex::new(None),
            restore_task: Mutex::new(None),
            operation_lock: Mutex::new(()),
            opening_readers: RwLock::new(()),
            live_subscriptions: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Attaches the live [`DaemonEventBus`] and, when enabled in production
    /// daemon mode, spawns a non-blocking session restore attempt.
    pub fn start_with_events(self: &Arc<Self>, events: DaemonEventBus) {
        self.attach_event_bus(events);

        if !self.auto_restore
            || std::env::var("FLINT_DISABLE_RELAY_AUTO_RESTORE")
                .is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        {
            return;
        }

        let bridge = Arc::clone(self);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            if let Ok(mut slot) = self.restore_task.try_lock() {
                if slot.is_none() {
                    let generation = self.current_generation();
                    *slot = Some(handle.spawn(async move {
                        bridge.restore_at_generation(generation).await;
                    }));
                }
            }
        }
    }

    pub fn attach_event_bus(self: &Arc<Self>, events: DaemonEventBus) {
        let mut bindings = BRIDGES.lock().unwrap_or_else(|p| p.into_inner());
        bindings.retain(|(bus, owner)| {
            owner.strong_count() != 0
                && bus
                    .upgrade()
                    .is_some_and(|bus| !bus.same_channel(&events.sender))
        });
        bindings.push((events.sender.downgrade(), Arc::downgrade(self)));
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
        let mut epoch = self.generation.write().unwrap_or_else(|p| p.into_inner());
        *epoch = epoch.wrapping_add(1);
        *epoch
    }

    fn current_generation(&self) -> u64 {
        *self.generation.read().unwrap_or_else(|p| p.into_inner())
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

        if should_fanout_peer_ui_event(event) {
            self.emit(event, tag_peer_event_source(payload, source_device_id));
        }
    }

    /// Updates cached presence and emits `account://device-presence` (used by
    /// the live Relay event loop and unit tests).
    pub async fn update_presence(&self, devices: Vec<DevicePresenceEntry>) {
        let controller_only = !self.serves_as_host().await;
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
            Some(svc) => svc.account_socket_connected().await,
            None => false,
        }
    }

    async fn owns_socket_task(&self) -> bool {
        match self.service.read().await.as_ref() {
            Some(svc) => svc.account_socket_serves_device().await.is_some(),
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

    // Both the current device setting and the role authenticated on this
    // socket must permit inbound commands. The UI projection is not policy.
    fn host_registration_priority() -> Option<DeviceRoutingPriority> {
        device::remote_control_allowed()
            .unwrap_or(false)
            .then_some(DeviceRoutingPriority::Primary)
    }

    async fn serves_as_host(&self) -> bool {
        self.routing_owner
            .read()
            .await
            .as_ref()
            .is_some_and(|owner| owner.serves_device)
            && Self::host_registration_priority().is_some()
    }

    pub async fn set_remote_control_allowed(self: &Arc<Self>, allowed: bool) -> Result<(), String> {
        let _op = self.operation_lock.lock().await;
        device::set_remote_control_allowed(allowed).map_err(|error| error.to_string())?;
        let role = self
            .routing_owner
            .read()
            .await
            .as_ref()
            .map(|owner| owner.serves_device);
        if role.is_some_and(|serves| serves != allowed) {
            // A role change needs a fresh handshake, not a status-bit update.
            self.stop_routing_inner().await;
            self.connect_devices_locked().await?;
        }
        Ok(())
    }

    pub async fn try_restore_persisted_session(self: &Arc<Self>) -> bool {
        self.restore_at_generation(self.current_generation()).await
    }

    async fn restore_at_generation(self: &Arc<Self>, expected: u64) -> bool {
        let _op = self.operation_lock.lock().await;
        if self.current_generation() != expected || self.is_authenticated().await {
            return false;
        }
        ensure_rustls_crypto_provider();
        // The outbox is not a login source and never starts a device route.
        let _ = session_store::retry_pending_revocations().await;
        let loaded = match session_store::load_session_detailed() {
            Ok(Some(record)) => record,
            Ok(None) => return false,
            Err(err) => {
                log::debug!("No persisted relay session restored: {err}");
                return false;
            }
        };
        let relay_url = loaded.relay_url;
        let migrate = persisted_relay_requires_migration(&relay_url);
        // Do not implicitly log in, even with shared identity. Preserve the
        // migration record and let explicit sign-in choose the new deployment.
        if migrate || validate_authenticated_relay_url(&relay_url).is_err() {
            self.token_expired.store(true, Ordering::Release);
            self.emit(
                ACCOUNT_LOGIN_STATE_EVENT,
                json!({
                    "logged_in": false, "reason": "relay_reauthentication_required"
                }),
            );
            return false;
        }
        let user_id = loaded.user_id;
        let session = AccountSession::new(loaded.token, user_id.clone(), loaded.master_key);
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
        if let Err(err) = self.connect_devices_locked().await {
            log::debug!("Restored relay session could not connect immediately (offline?): {err}");
        }
        self.is_authenticated().await
    }

    /// Attempts live Relay authentication via the shared GitHub identity.
    pub async fn login_live(self: &Arc<Self>, relay_url: Option<String>) -> Result<String, String> {
        let _op = self.operation_lock.lock().await;
        ensure_rustls_crypto_provider();
        let target_relay = relay_url
            .filter(|u| !u.trim().is_empty())
            .unwrap_or_else(|| RemoteConnectConfig::default().openbitfun_server_url);
        validate_authenticated_relay_url(&target_relay).map_err(|e| e.to_string())?;
        let identity =
            DeviceIdentity::from_current_machine().map_err(|e| format!("detect device: {e}"))?;
        let client = AccountClient::new();
        let (session, profile) = client
            .login_with_identity(&target_relay, &identity, DEVICE_KIND_DESKTOP)
            .await
            .map_err(|e| format!("{e}"))?;

        let previous = self.account.read().await.clone();
        if let Err(error) = session_store::save_issued_session(
            &session,
            &target_relay,
            Some(&identity.device_id),
            previous.as_ref().map(|c| c.session.token.as_str()),
        )
        .await
        {
            let _ = client.revoke_token(&target_relay, &session).await;
            return Err(format!("Cannot persist Relay sign-in: {error}"));
        }
        let generation = self.bump_generation();
        self.stop_routing_inner().await;
        if let Some(previous) = previous {
            previous.session.retire_device_transports().await;
            if previous.session.token != session.token || previous.relay_url != target_relay {
                if let Err(error) = client
                    .revoke_token(&previous.relay_url, &previous.session)
                    .await
                {
                    log::warn!("Previous Relay credential revocation was not confirmed: {error}");
                }
            }
        }
        let user_id = session.user_id.clone();
        *self.account.write().await = Some(LiveAccountContext {
            session: session.clone(),
            relay_url: target_relay.clone(),
            generation,
        });
        self.token_expired.store(false, Ordering::Release);
        session_store::save_credential_hint(&profile.login, &target_relay);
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
        self.connect_devices_locked().await
    }

    async fn connect_devices_locked(self: &Arc<Self>) -> Result<Vec<DevicePresenceEntry>, String> {
        let ctx = self
            .account
            .read()
            .await
            .clone()
            .ok_or_else(|| "not logged in".to_string())?;
        self.ensure_service().await?;

        let host_priority = Self::host_registration_priority();
        let serves = host_priority.is_some();
        let identity =
            DeviceIdentity::from_current_machine().map_err(|e| format!("detect device: {e}"))?;

        // Reuse existing live socket if generation & token match and socket is active.
        if let Some(owner) = self.routing_owner.read().await.clone() {
            if owner.account_generation == ctx.generation
                && owner.account_token == ctx.session.token
                && owner.serves_device == serves
                && self.owns_socket_task().await
            {
                return Ok(self.online_devices.read().await.clone());
            }
        }

        self.stop_routing_inner().await;

        let (notify_tx, mut notify_rx) = mpsc::unbounded_channel::<(String, Value)>();
        let notifier: Arc<dyn HostStreamNotifier> =
            Arc::new(DaemonHostStreamNotifier { tx: notify_tx });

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
                    if openbitfun_core::service::remote_connect::relay_client::is_permanent_auth_rejection(&err) {
                        self.handle_expired_token_locked(ctx.generation, &ctx.session.token, &msg)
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
            serves_device: serves,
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
        let mut permissions = match (self.native_manager(), self.host_stream_hub().await) {
            (Some(manager), Some(hub)) if serves => {
                Some(NativePermissionFeed::new(hub, manager.permission_broker()))
            }
            _ => None,
        };
        let routing_handle = tokio::spawn(async move {
            if let Some(feed) = &mut permissions {
                feed.refresh().await;
            }
            loop {
                // A busy incoming controller must not starve mailbox changes.
                if let Some(feed) = &mut permissions {
                    if feed.revisions.has_changed().unwrap_or(false) {
                        feed.refresh().await;
                    }
                }
                let maybe_ev = tokio::select! {
                    biased;
                    _ = loop_cancel.changed() => None,
                    _ = device::wait_for_remote_control_change(serves) => {
                        let _op = loop_bridge.operation_lock.lock().await;
                        if loop_bridge.is_owner_current(&loop_owner).await {
                            loop_bridge.stop_routing_inner().await;
                            loop_bridge.emit_device_presence(&[], true);
                        }
                        None
                    },
                    ev = event_rx.recv() => ev,
                    _ = NativePermissionFeed::changed(&mut permissions) => {
                        if let Some(feed) = &mut permissions {
                            feed.refresh().await;
                        }
                        continue;
                    }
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
                                permissions.as_mut(),
                            )
                            .await;
                    }
                    RelayEvent::Disconnected => {
                        *loop_bridge.online_devices.write().await = Vec::new();
                        loop_bridge.emit_device_presence(&[], !serves);
                    }
                    RelayEvent::Reconnected => {
                        if let Some(feed) = &mut permissions {
                            feed.refresh().await;
                        }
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
        let _op = self.operation_lock.lock().await;
        self.handle_expired_token_locked(expected_generation, token, reason)
            .await;
    }

    async fn handle_expired_token_locked(
        &self,
        expected_generation: u64,
        token: &str,
        reason: &str,
    ) {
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
        if let Some(ctx) = self.account.write().await.take() {
            ctx.session.retire_device_transports().await;
        }
        self.stop_routing_inner().await;
        if let Err(error) = session_store::clear_rejected_session(token) {
            log::warn!("Failed to retire rejected Relay credential: {error}");
        }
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
        permissions: Option<&mut NativePermissionFeed>,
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

        if !self.is_owner_current(owner).await {
            return;
        }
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
                if !self.serves_as_host().await {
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
                if !self.serves_as_host().await {
                    return;
                }
                let hub = self.host_stream_hub().await;
                let resp = self
                    .answer_host_command(owner, &other, source_device_id, hub.as_ref(), permissions)
                    .await;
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

    async fn answer_host_command(
        &self,
        owner: &RoutingOwner,
        command: &RemoteCommand,
        source: &str,
        hub: Option<&Arc<HostStreamHub>>,
        mut permissions: Option<&mut NativePermissionFeed>,
    ) -> Value {
        let opens_catalog = matches!(command, RemoteCommand::ReadStream { request } if request.stream_id == HOST_CATALOG_ID)
            || matches!(command, RemoteCommand::HostInvoke { command, .. } if command == "subscribe_permission_requests");
        if opens_catalog {
            // A first reader cannot rely on appends made before its stream
            // existed. Seed it using the same revision tracker as live edits.
            if let Some(feed) = permissions.as_deref_mut() {
                if !feed.hub.is_active(HOST_CATALOG_ID) {
                    feed.hub.activate(HOST_CATALOG_ID);
                    feed.refresh().await;
                }
            }
        }
        // The native mailbox is not a transcript source. Preserve the explicit
        // history-unavailable response until a real history provider is bound.
        if let Some(response) = handle_host_stream_command_with_source(
            hub,
            source,
            command,
            SessionHistorySource::Unavailable,
        )
        .await
        {
            return json!(response);
        }
        if let Some(response) = self
            .native_permission_reply(owner, command, source, hub.map(Arc::as_ref))
            .await
        {
            // If a full mailbox read caught a short-lived request between
            // coalesced signals, its later removal must still invalidate it.
            if let (
                Some(feed),
                RemoteResponse::HostInvokeResult {
                    value: Some(value),
                    ok: true,
                    ..
                },
            ) = (permissions, &response)
            {
                if let Some(rows) = value
                    .pointer("/permissions/requests")
                    .unwrap_or(value)
                    .as_array()
                {
                    feed.previous.extend(
                        rows.iter()
                            .filter_map(|r| r.get("sessionId")?.as_str().map(str::to_owned)),
                    );
                }
            }
            return json!(response);
        }
        if let RemoteCommand::HostInvoke { command: name, args } = command {
            if self.catalog.get().is_some_and(|(_, allowed)| allowed.contains_key(name)) {
                if !owner.serves_device || !self.is_owner_current(owner).await || Self::host_registration_priority().is_none() {
                    return json!(RemoteResponse::HostInvokeResult { ok: false, value: None, error: Some("Peer catalog route is no longer authorized".into()) });
                }
                let response = match self.read_catalog(name, args).await {
                    Ok(_) if !self.is_owner_current(owner).await || Self::host_registration_priority().is_none() =>
                        RemoteResponse::HostInvokeResult { ok: false, value: None, error: Some("Peer catalog route retired during read".into()) },
                    Ok(value) => RemoteResponse::HostInvokeResult { ok: true, value: Some(value), error: None },
                    Err(error) => RemoteResponse::HostInvokeResult { ok: false, value: None, error: Some(error) },
                };
                return json!(response);
            }
        }
        self.execute_control_remote_command(command, source).await
    }

    async fn native_permission_reply(
        &self,
        owner: &RoutingOwner,
        command: &RemoteCommand,
        source: &str,
        hub: Option<&HostStreamHub>,
    ) -> Option<RemoteResponse> {
        let invoke = match command {
            RemoteCommand::ConfirmTool { .. } | RemoteCommand::RejectTool { .. } => None,
            RemoteCommand::HostInvoke { command, args }
                if matches!(
                    command.as_str(),
                    "get_session_interaction_mailbox"
                        | "get_session_interaction_snapshot"
                        | "list_pending_permission_requests"
                        | "get_pending_permission_requests"
                        | "subscribe_permission_requests"
                        | "respond_permission"
                        | "respond_to_permission_request"
                        | "respond_permission_batch"
                ) =>
            {
                Some((command.as_str(), unwrap_request(args)))
            }
            _ => return None,
        };

        // Fence the synchronous read/decision itself, not just decrypt or
        // reply delivery. A retired account or controller-only socket cannot
        // read the mailbox or release a waiter while logout is draining it.
        let route = self.routing_owner.read().await;
        let epoch = self.generation.read().unwrap_or_else(|p| p.into_inner());
        let result = (|| -> Result<Value, String> {
            if !owner.serves_device
                || route.as_ref() != Some(owner)
                || *epoch != owner.account_generation
                || Self::host_registration_priority().is_none()
            {
                return Err("Remote permission route is no longer authorized".into());
            }
            let manager = self
                .native_manager()
                .ok_or("Native permission mailbox unavailable")?;
            let broker = manager.permission_broker();
            if let Some((name, args)) = invoke {
                let session = args
                    .get("sessionId")
                    .or_else(|| args.get("session_id"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                return match name {
                    "get_session_interaction_mailbox" | "get_session_interaction_snapshot" => {
                        Ok(manager
                            .interaction_snapshot(session.ok_or("Missing 'sessionId' parameter")?))
                    }
                    "list_pending_permission_requests" | "get_pending_permission_requests" => {
                        Ok(Value::Array(broker.pending_requests(session)))
                    }
                    "subscribe_permission_requests" => {
                        // Same leased, encrypted hint transport as ReadStream.
                        // The controller fetches the authoritative list after subscribing.
                        hub.ok_or("Native permission stream unavailable")?.read(source,
                            &openbitfun_core::service::remote_connect::host_stream::StreamReadRequest {
                                stream_id: HOST_CATALOG_ID.into(),
                                subscribe: true,
                                limit: Some(1),
                                ..Default::default()
                            }).map_err(|e| e.to_string())?;
                        Ok(Value::Null)
                    }
                    _ => {
                        let batch = name == "respond_permission_batch";
                        let value = manager.answer_permission(args, batch)?;
                        if value.get("resolved") == Some(&Value::Bool(true))
                            || value.as_array().is_some_and(|ids| !ids.is_empty())
                        {
                            Ok(value)
                        } else {
                            Err("Permission reply was not accepted for a pending request".into())
                        }
                    }
                };
            }

            let resolved = match command {
                RemoteCommand::ConfirmTool {
                    tool_id,
                    updated_input: None,
                } => broker.resolve(tool_id, true, None),
                RemoteCommand::ConfirmTool { .. } => {
                    return Err("Editing tool input during native approval is not supported".into())
                }
                RemoteCommand::RejectTool { tool_id, reason } => {
                    broker.resolve(tool_id, false, reason.clone())
                }
                _ => unreachable!(),
            };
            resolved
                .then_some(Value::Null)
                .ok_or_else(|| "Permission request is no longer pending".into())
        })();

        Some(match (command, result) {
            (RemoteCommand::HostInvoke { .. }, Ok(value)) => RemoteResponse::HostInvokeResult {
                ok: true,
                value: Some(value),
                error: None,
            },
            (RemoteCommand::HostInvoke { .. }, Err(error)) => RemoteResponse::HostInvokeResult {
                ok: false,
                value: None,
                error: Some(error),
            },
            (_, Err(message)) => RemoteResponse::Error { message },
            (RemoteCommand::ConfirmTool { tool_id, .. }, Ok(_)) => {
                RemoteResponse::InteractionAccepted {
                    action: "confirm_tool".into(),
                    target_id: tool_id.clone(),
                }
            }
            (RemoteCommand::RejectTool { tool_id, .. }, Ok(_)) => {
                RemoteResponse::InteractionAccepted {
                    action: "reject_tool".into(),
                    target_id: tool_id.clone(),
                }
            }
            _ => unreachable!(),
        })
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
                            "capabilities": {"workspace_id_references_v1": self.catalog.get().is_some_and(|(_, h)| h.contains_key("list_persisted_sessions_page") && h.contains_key("get_opened_workspaces"))},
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

    /// Controller-only and reconnecting sockets cannot accept invitations.
    pub(crate) async fn host_pairing_status(&self) -> Result<(bool, Option<String>), String> {
        let _op = self.operation_lock.lock().await;
        let allowed = device::remote_control_allowed().map_err(|e| e.to_string())?;
        if allowed
            && self
                .routing_owner
                .read()
                .await
                .as_ref()
                .is_some_and(|o| o.serves_device)
        {
            if let Some(service) = self.service.read().await.as_ref() {
                if service.is_device_connected().await {
                    return Ok((allowed, service.device_relay_url().await));
                }
            }
        }
        Ok((allowed, None))
    }

    pub async fn start_official_invitation(self: &Arc<Self>) -> Result<ConnectionResult, String> {
        let _op = self.operation_lock.lock().await;
        if !self.is_authenticated().await {
            return Err("Not logged in to the account Relay".into());
        }
        self.ensure_service().await?;
        {
            let holder = self.service.read().await;
            holder
                .as_ref()
                .ok_or("remote connect service not initialized")?
                .prepare_relay(&ConnectionMethod::OpenBitFunServer)
                .await
                .map_err(|e| e.to_string())?;
        }
        self.connect_devices_locked().await?;
        let holder = self.service.read().await;
        holder
            .as_ref()
            .ok_or("remote connect service not initialized")?
            .start(ConnectionMethod::OpenBitFunServer)
            .await
            .map_err(|e| format!("start remote connect: {e}"))
    }

    pub async fn online_devices_if_live(&self) -> Option<Vec<DevicePresenceEntry>> {
        if !self.is_authenticated().await {
            return None;
        }
        Some(if self.is_connected().await {
            self.online_devices.read().await.clone()
        } else {
            Vec::new()
        })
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
                if err.is::<RelayUnauthorized>() {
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
            if err.is::<RelayUnauthorized>() {
                self.handle_expired_token(ctx.generation, &ctx.session.token, &msg)
                    .await;
            }
            return Err(msg);
        }
        let is_self =
            self.authenticated_device_id.read().await.as_deref() == Some(target_device_id);
        if is_self {
            let _op = self.operation_lock.lock().await;
            if self.current_generation() == ctx.generation {
                self.sign_out_locked(false, |_| {
                    self.emit(ACCOUNT_LOGIN_STATE_EVENT, json!({ "logged_in": false }));
                    Ok(())
                })
                .await?;
            }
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
        .map_err(|_| format!("device RPC timed out after {timeout_ms}ms"))?;
        match resp {
            Ok(response) => Ok(Some(response)),
            Err(error) => {
                let message = error.to_string();
                if error.is::<RelayUnauthorized>() || openbitfun_core::service::remote_connect::relay_client::is_permanent_auth_rejection(&error) {
                    self.handle_expired_token(ctx.generation, &ctx.session.token, &message).await;
                }
                Err(message)
            }
        }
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
        let owner = self
            .routing_owner
            .read()
            .await
            .clone()
            .filter(|owner| owner.account_generation == ctx.generation)
            .ok_or("device routing not connected")?;
        let before_send = ctx.session.peer_message_guard();
        let cmd = RemoteCommand::ExecuteOnDevice {
            session_id,
            content,
            agent_type,
            workspace_path,
        };
        let plaintext = serde_json::to_string(&cmd).map_err(|e| e.to_string())?;
        let (encrypted, nonce, uses_zstd) = ctx
            .session
            .encrypt_for_peer_with_encoding(&ctx.relay_url, target_device_id, &plaintext)
            .await
            .map_err(|e| format!("encrypt ExecuteOnDevice: {e}"))?;
        let correlation_id = Uuid::new_v4().to_string();
        let holder = self.service.read().await;
        let svc = holder
            .as_ref()
            .ok_or_else(|| "remote connect service not initialized".to_string())?;
        if !svc
            .send_device_message_if_connection_guarded(
                owner.service_connection_id,
                target_device_id,
                &correlation_id,
                &encrypted,
                &nonce,
                || before_send(uses_zstd),
            )
            .await
            .map_err(|e| format!("send ExecuteOnDevice: {e}"))?
        {
            return Err("device routing changed before ExecuteOnDevice".into());
        }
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
        let mut cancelled = self.cancel_tx.subscribe();
        let _opening = self.opening_readers.read().await;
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

        let open = HostStreamSubscriber::start(
            ctx.session,
            ctx.relay_url,
            target_device_id,
            session_id,
            Arc::new(move |event| {
                // Keep the check and synchronous bus publication on the same
                // side of logout, including callbacks during the first page.
                let epoch = emit_bridge
                    .generation
                    .read()
                    .unwrap_or_else(|p| p.into_inner());
                if *epoch != generation {
                    anyhow::bail!("account subscription retired");
                }
                if event.event.starts_with("host://") || event.event.starts_with("app-update://")
                    || event.event == "agentic://openbitfun-control-request" {
                    anyhow::bail!("Not a peer session event");
                }
                let payload = tag_stream_delivery(
                    &event.session_id,
                    &event.event,
                    event.payload,
                    &emit_source,
                    &emit_sub_id,
                );
                emit_bridge.emit(&event.event, payload);
                Ok(())
            }),
            Arc::new(move |error| {
                let epoch = err_bridge
                    .generation
                    .read()
                    .unwrap_or_else(|p| p.into_inner());
                if *epoch == generation {
                    err_bridge.emit_session_sync_error(
                        &err_source,
                        &err_session,
                        Some(&err_sub_id),
                        &error,
                        true,
                    );
                }
            }),
        );
        let subscriber = tokio::select! {
            biased;
            _ = cancelled.changed() => return Err("account context changed".into()),
            reader = open => reader.map_err(|err| err.to_string())?,
        };
        let mut subscriptions = self.live_subscriptions.lock().await;
        if self.current_generation() != generation || cancelled.has_changed().unwrap_or(true) {
            drop(subscriptions);
            subscriber.close_and_wait().await;
            return Err("account context changed".to_string());
        }
        subscriptions.insert(sub_id.clone(), subscriber);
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
        self.cancel_routing_epoch();
        let subscribers = {
            let _drained = self.opening_readers.write().await;
            std::mem::take(&mut *self.live_subscriptions.lock().await)
        };
        for subscriber in subscribers.into_values() {
            subscriber.close_and_wait().await;
        }

        for slot in [&self.routing_task, &self.notifier_task] {
            if let Some(handle) = slot.lock().await.take() {
                // The consumer can expire its own generation on AuthError.
                if Some(handle.id()) != tokio::task::try_id() {
                    handle.abort();
                    let _ = handle.await;
                }
            }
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
        let _op = self.operation_lock.lock().await;
        self.stop_routing_inner().await;
        if let Some(svc) = self.service.read().await.as_ref() {
            svc.stop_relay().await;
        }
        self.emit_device_presence(&[], false);
    }

    /// Hold the routing lifecycle through identity persistence and public
    /// notification. Otherwise a queued login could publish the next account
    /// between retiring the previous socket and emitting signed-out.
    pub(crate) async fn sign_out<F>(&self, revoke_token: bool, finish: F) -> Result<(), String>
    where
        F: FnOnce(bool) -> Result<(), String> + Send,
    {
        let _op = self.operation_lock.lock().await;
        self.sign_out_locked(revoke_token, finish).await
    }

    async fn sign_out_locked<F>(&self, revoke_token: bool, finish: F) -> Result<(), String>
    where
        F: FnOnce(bool) -> Result<(), String> + Send,
    {
        self.bump_generation();
        let active = self
            .account
            .write()
            .await
            .take()
            .map(|c| (c.session, c.relay_url));
        if let Some((session, _)) = active.as_ref() {
            session.fence_device_transports();
        }
        self.stop_routing_inner().await;
        if let Some(svc) = self.service.read().await.as_ref() {
            svc.stop_relay().await;
        }
        let unconfirmed = match session_store::logout_session(active, revoke_token).await {
            Ok(_) => None,
            Err(error) if error.is::<session_store::RevocationUnconfirmed>() => Some(error),
            Err(error) => return Err(error.to_string()),
        };
        session_store::clear_credential_hint();
        self.token_expired.store(false, Ordering::Release);
        self.emit_device_presence(&[], false);
        finish(unconfirmed.is_some())?;
        unconfirmed.map_or(Ok(()), |error| Err(error.to_string()))
    }

    /// Cleanly terminates all Relay background tasks, WebSocket connections,
    /// and active `HostStreamSubscriber` leases on daemon shutdown.
    pub async fn shutdown(&self) {
        let _op = self.operation_lock.lock().await;
        self.bump_generation();
        if let Some(ctx) = self.account.write().await.take() {
            ctx.session.retire_device_transports().await;
        }
        if let Some(handle) = self.restore_task.lock().await.take() {
            handle.abort();
            let _ = handle.await;
        }
        self.stop_routing_inner().await;
        if let Some(svc) = self.service.read().await.as_ref() {
            svc.stop_all().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::system::{register_system_commands, AccountIdentityStore};
    use crate::DaemonRouter;
    use openbitfun_core::service::remote_connect::{
        host_stream::{StreamPage, StreamReadRequest},
        host_stream_subscriber::StreamTransport,
    };
    use std::path::PathBuf;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::{TcpListener, TcpStream};

    struct Root(PathBuf);
    impl Root {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("flint-relay-test-{}", Uuid::new_v4()));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn bridge(&self) -> Arc<DaemonRelayBridge> {
            Arc::new(DaemonRelayBridge::new(
                Arc::new(ConfigStore::new(self.0.join("config.json"))),
                false,
            ))
        }
    }
    impl Drop for Root {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn pairing_router(root: &Root) -> (Arc<DaemonRelayBridge>, DaemonRouter, DaemonEventBus) {
        use crate::remote_spark_voice::{
            register_remote_spark_voice_commands, RemoteSparkVoiceStore,
        };
        let config = Arc::new(ConfigStore::new(root.0.join("config.json")));
        let store = Arc::new(RemoteSparkVoiceStore::new(root.0.clone(), config));
        let bridge = store.relay_bridge().clone();
        let mut router = DaemonRouter::new();
        register_remote_spark_voice_commands(&mut router, store);
        (bridge, router, DaemonEventBus::new(32))
    }

    #[tokio::test]
    async fn remote_connect_ignores_legacy_online_bits_and_uses_the_device_policy() {
        let root = Root::new();
        let path = root.0.join("remote_connect_state.json");
        let legacy = json!({
            "remote_control_allowed": false, "server_connected": true, "lan_connected": true,
            "active_method": "bot_weixin", "server_url": "https://obsolete.invalid/invite",
            "lan_url": "http://127.0.0.1:9700", "bot_connected": "bot_weixin",
            "bot_verbose_mode": true
        })
        .to_string();
        std::fs::write(&path, &legacy).unwrap();
        session_store::with_session_store_directory_for_test(root.0.clone(), async {
            let (_, router, bus) = pairing_router(&root);
            let mut events = bus.subscribe();
            let cached = json!([{
                "device_id":"old-device", "device_name":"Offline host", "device_alias":"Saved alias",
                "online":true, "last_seen_at":1
            }]).to_string();
            let directory = root.0.join("account_devices.json");
            std::fs::write(&directory, &cached).unwrap();
            assert!(router.dispatch("account_login", json!({"user_id":"local-only"}), bus.clone()).await.error.is_some());
            assert!(router.dispatch("account_connect_devices", json!({}), bus.clone()).await.error.is_some());
            let online = router.dispatch("account_online_devices", json!({}), bus.clone()).await;
            assert_eq!(online.result.unwrap(), json!([]));
            let caps = router.dispatch("account_relay_capabilities", json!({}), bus.clone()).await;
            assert_eq!(caps.result.unwrap(), json!([]));
            let known = router.dispatch("account_list_devices", json!({}), bus.clone()).await.result.unwrap();
            assert_eq!(known[0]["device_alias"], "Saved alias");
            assert_eq!(known[0]["online"], false);
            assert_eq!(std::fs::read_to_string(directory).unwrap(), cached);
            let status = || router.dispatch("remote_connect_status", json!({}), bus.clone());
            let snapshot = status().await.result.unwrap();
            assert_eq!(snapshot["remote_control_allowed"], true);
            assert_eq!(snapshot["relay_connected"], false);
            assert_eq!(snapshot["bot_verbose_mode"], true);
            for field in ["active_method", "relay_url", "bot_connected"] {
                assert!(snapshot[field].is_null());
            }
            assert!(snapshot["connections"]
                .as_array()
                .unwrap()
                .iter()
                .all(|r| r["relay_connected"] == false && r["relay_url"].is_null()));
            let methods = router
                .dispatch("remote_connect_get_methods", json!({}), bus.clone())
                .await
                .result
                .unwrap();
            let methods = methods.as_array().unwrap();
            assert_eq!(methods.len(), 1);
            assert_eq!(methods[0]["id"], "openbitfun_server");
            assert_eq!(methods[0]["available"], false);
            for (method, expected) in [
                ("openbitfun_server", "Not logged in"),
                ("lan", "disabled"),
                ("bot_telegram", "Unsupported"),
                ("bot_feishu", "Unsupported"),
                ("bot_weixin", "Unsupported"),
            ] {
                let failed = router
                    .dispatch(
                        "remote_connect_start",
                        json!({"method": method}),
                        bus.clone(),
                    )
                    .await;
                assert!(failed.result.is_none());
                assert!(failed.error.unwrap().message.contains(expected), "{method}");
            }
            assert!(
                events.try_recv().is_err(),
                "failed start published a status"
            );
            let set = |allowed| {
                router.dispatch(
                    "remote_connect_set_allowed",
                    json!({"allowed":allowed}),
                    bus.clone(),
                )
            };
            assert!(set(false).await.error.is_none());
            assert!(DaemonRelayBridge::host_registration_priority().is_none());
            let published = events.try_recv().unwrap();
            assert_eq!(
                published.event,
                crate::remote_spark_voice::REMOTE_CONNECT_STATUS_EVENT
            );
            assert_eq!(published.payload, status().await.result.unwrap());
            assert_eq!(published.payload["remote_control_allowed"], false);
            // Another device-local host can change the same setting.
            device::set_remote_control_allowed(true).unwrap();
            assert_eq!(
                status().await.result.unwrap()["remote_control_allowed"],
                true
            );
            let marker = root.0.join("device_identity.remote-control-disabled");
            std::fs::create_dir(&marker).unwrap();
            for allowed in [true, false] {
                assert!(set(allowed).await.error.is_some());
                assert!(events.try_recv().is_err(), "failed write published success");
                assert!(DaemonRelayBridge::host_registration_priority().is_none());
                assert_eq!(
                    status().await.result.unwrap()["remote_control_allowed"],
                    false
                );
            }
            assert_eq!(std::fs::read_to_string(&path).unwrap(), legacy);
        })
        .await;
    }

    #[tokio::test]
    async fn remote_connect_propagates_official_route_start_failure() {
        let root = Root::new();
        session_store::with_session_store_directory_for_test(root.0.clone(), async {
            let (bridge, router, bus) = pairing_router(&root);
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            *bridge.account.write().await = Some(LiveAccountContext {
                session: AccountSession::new("fixture".into(), "user".into(), [3;32]),
                relay_url: format!("http://{}", listener.local_addr().unwrap()),
                generation: bridge.current_generation(),
            });
            let methods = router.dispatch("remote_connect_get_methods", json!({}), bus.clone()).await;
            assert_eq!(methods.result.unwrap()[0]["available"], true);
            let refuse = async {
                let (socket, _) = listener.accept().await.unwrap();
                let mut socket = BufReader::new(socket);
                let mut headers = String::new();
                while !headers.ends_with("\r\n\r\n") {
                    assert!(socket.read_line(&mut headers).await.unwrap() > 0);
                }
                socket.get_mut().write_all(
                    b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                ).await.unwrap();
            };
            let (failed, ()) = tokio::time::timeout(Duration::from_secs(10), async {
                tokio::join!(router.dispatch("remote_connect_start", json!({"method":"openbitfun_server"}), bus.clone()), refuse)
            }).await.unwrap();
            assert!(failed.result.is_none());
            let error = failed.error.unwrap().message;
            // Depending on which WS driver signal wins, the handshake reports
            // HTTP refusal or the closed connection, never a pairing result.
            assert!(error.contains("503") || error == "Relay connection closed", "{error}");
            assert!(bridge.is_authenticated().await);
            device::set_remote_control_allowed(false).unwrap();
            let upstream = bridge.start_official_invitation().await.unwrap_err();
            assert!(upstream.contains("Remote control is disabled"));
            let denied = router.dispatch("remote_connect_start", json!({"method":"openbitfun_server"}), bus.clone()).await;
            assert_eq!(denied.error.unwrap().message, upstream);
            let snapshot = router.dispatch("remote_connect_status", json!({}), bus).await.result.unwrap();
            assert_eq!(snapshot["relay_connected"], false);
            assert!(snapshot["relay_url"].is_null());
            assert!(!root.0.join("remote_connect_state.json").exists());
            bridge.shutdown().await;
        }).await;
    }

    struct MailboxPeer {
        bridge: Arc<DaemonRelayBridge>,
        manager: Arc<DaemonKernelManager>,
        owner: RoutingOwner,
        hub: Arc<HostStreamHub>,
        feed: NativePermissionFeed,
    }

    impl MailboxPeer {
        async fn new(root: &Root) -> Self {
            let (bridge, mut router, bus) = pairing_router(root);
            let manager = Arc::new(DaemonKernelManager::new(
                root.0.clone(),
                bridge.config_store.clone(),
                Arc::new(crate::workspace::WorkspaceStore::new(
                    root.0.join("workspaces.json"),
                )),
                Arc::new(crate::sessions::SessionStore::new(root.0.join("sessions"))),
            ));
            crate::kernel::register_kernel_commands(&mut router, manager.clone());
            // Exercise the two real startup hooks, without a desktop or socket.
            DaemonRouter::run_startup_hooks_with_router(&Arc::new(router), bus);
            assert!(Arc::ptr_eq(&bridge.native_manager().unwrap(), &manager));
            let owner = RoutingOwner {
                account_generation: bridge.current_generation(),
                account_token: "fixture".into(),
                service_connection_id: 1,
                serves_device: true,
            };
            *bridge.routing_owner.write().await = Some(owner.clone());
            let hub = Self::hub();
            let feed = NativePermissionFeed::new(hub.clone(), manager.permission_broker());
            Self {
                bridge,
                manager,
                owner,
                hub,
                feed,
            }
        }

        fn hub() -> Arc<HostStreamHub> {
            let (tx, _) = mpsc::unbounded_channel();
            HostStreamHub::start(Arc::new(DaemonHostStreamNotifier { tx }))
        }

        async fn command(&mut self, wire: Value) -> Value {
            let cmd = serde_json::from_value(wire).unwrap();
            self.bridge
                .answer_host_command(
                    &self.owner,
                    &cmd,
                    "peer",
                    Some(&self.hub),
                    Some(&mut self.feed),
                )
                .await
        }

        async fn invoke(&mut self, command: &str, args: Value) -> Value {
            self.command(json!({"cmd":"host_invoke","command":command,"args":{"request":args}}))
                .await
        }

        async fn ask(&self, session: &str, id: &str) -> JoinHandle<flint_kernel::ApprovalDecision> {
            use flint_kernel::{
                BashPermissionPolicy, PermissionIntent, PermissionPort, PermissionRequest,
            };
            let broker = self.manager.permission_broker();
            let mut signal = broker.subscribe_revisions();
            let port = crate::kernel::DaemonPermissionPort::new(
                session,
                broker.clone(),
                Arc::new(|_, _| {}),
            );
            let id = id.to_owned();
            let waiter = tokio::spawn(async move {
                port.authorize(PermissionRequest {
                    call_id: id,
                    tool_name: "Write".into(),
                    description: "private prompt".into(),
                    intents: vec![PermissionIntent::WritePath {
                        path: "private-path".into(),
                    }],
                    policy: BashPermissionPolicy::AlwaysAsk,
                })
                .await
            });
            tokio::time::timeout(Duration::from_secs(3), signal.changed())
                .await
                .unwrap()
                .unwrap();
            waiter
        }
    }

    #[tokio::test]
    async fn catalog_peer_reads_only_named_operations_on_current_serving_route() {
        let root = Root::new();
        session_store::with_session_store_directory_for_test(root.0.clone(), async {
            let mut peer = MailboxPeer::new(&root).await;
            let ws = Arc::new(crate::workspace::WorkspaceStore::new(root.0.join("catalog.json")));
            let project = ws.open_path(root.0.to_str().unwrap()).await.unwrap();
            let mut catalog = DaemonRouter::new();
            crate::workspace::register_workspace_commands(&mut catalog,ws.clone());
            catalog.register("list_persisted_sessions_page",|args,_| async move {Ok(args)});
            catalog.register("write_file_content",|_,_| async move {panic!("not a catalog read")});
            peer.bridge.attach_catalog(ws,&catalog);
            let opened = peer.invoke("get_opened_workspaces",json!({})).await;
            assert_eq!(opened["ok"],true,"{opened}");
            assert_eq!(opened["value"][0]["id"],project.id);
            let page = peer.invoke("list_persisted_sessions_page",json!({"workspacePath":project.root_path,
                "limit":1000,"refreshExternalDiscovery":true})).await;
            assert_eq!(page["value"]["request"],json!({"workspace_id":project.id,"limit":100,"cursor":null}));
            assert_eq!(peer.invoke("list_persisted_sessions_page",json!({"workspaceId":"unknown"})).await["ok"],false);
            assert_eq!(peer.invoke("write_file_content",json!({})).await["ok"],false);
            assert!(should_fanout_peer_ui_event("workspace-catalog-changed"));
            for event in ["host://app-update-apply","app-update://progress","agentic://openbitfun-control-request"] {
                assert!(!should_fanout_peer_ui_event(event));
            }
            device::set_remote_control_allowed(false).unwrap();
            assert_eq!(peer.invoke("get_opened_workspaces",json!({})).await["ok"],false);
            device::set_remote_control_allowed(true).unwrap();
            peer.owner.serves_device = false;
            assert_eq!(peer.invoke("get_opened_workspaces",json!({})).await["ok"],false);
            peer.owner.serves_device = true;
            peer.bridge.bump_generation();
            assert_eq!(peer.invoke("get_opened_workspaces",json!({})).await["ok"],false);
            peer.hub.close();
        }).await;
    }

    #[tokio::test]
    async fn native_permissions_rehydrate_before_first_read_and_release_the_original_waiter() {
        let root = Root::new();
        session_store::with_session_store_directory_for_test(root.0.clone(), async {
            let mut peer = MailboxPeer::new(&root).await;
            let waiter = peer.ask("session-a", "pending-before-reconnect").await;
            peer.feed.refresh().await;
            peer.hub.close(); // Losing the host stream must not cancel the tool.
            peer.hub = MailboxPeer::hub();
            peer.feed =
                NativePermissionFeed::new(peer.hub.clone(), peer.manager.permission_broker());
            peer.feed.refresh().await;
            let page = peer
                .command(json!({"cmd":"read_stream","stream_id":HOST_CATALOG_ID,"subscribe":true}))
                .await;
            assert_eq!(page["resp"], "stream_page");
            let events = page["events"].as_array().unwrap();
            assert_eq!(events.len(), 1);
            let revision = peer.manager.permission_broker().revision();
            assert_eq!(events[0]["event"], SESSION_INTERACTION_CHANGED_EVENT);
            assert_eq!(
                events[0]["payload"],
                json!({"sessionId":"session-a","permissionsRevision":revision})
            );
            assert!(!page.to_string().contains("private"));
            let subscription = peer
                .invoke("subscribe_permission_requests", json!({}))
                .await;
            assert_eq!(subscription["ok"], true);
            assert!(peer.hub.subscriber_count(HOST_CATALOG_ID) > 0);
            let mailbox = peer
                .invoke(
                    "get_session_interaction_mailbox",
                    json!({"sessionId":"session-a"}),
                )
                .await;
            assert_eq!(mailbox["value"]["permissions"]["revision"], revision);
            assert_eq!(
                mailbox["value"]["permissions"]["requests"][0]["requestId"],
                "pending-before-reconnect"
            );
            let other = peer
                .invoke(
                    "get_session_interaction_mailbox",
                    json!({"sessionId":"other"}),
                )
                .await;
            assert_eq!(other["value"]["permissions"]["requests"], json!([]));

            let answer = json!({"requestId":"pending-before-reconnect","reply":"once"});
            assert_eq!(
                peer.invoke("respond_permission", answer.clone()).await["ok"],
                true
            );
            assert!(matches!(
                waiter.await.unwrap(),
                flint_kernel::ApprovalDecision::Allow
            ));
            assert_eq!(peer.invoke("respond_permission", answer).await["ok"], false);
            peer.feed.revisions.changed().await.unwrap();
            peer.feed.refresh().await;
            let next = peer
                .command(
                    json!({"cmd":"read_stream","stream_id":HOST_CATALOG_ID,"after":page["cursor"]}),
                )
                .await;
            let latest = peer.manager.permission_broker().revision();
            assert!(latest > revision);
            assert_eq!(
                next["events"][0]["payload"],
                json!({"sessionId":"session-a","permissionsRevision":latest})
            );
            assert_eq!(
                peer.invoke("list_pending_permission_requests", json!({}))
                    .await["value"],
                json!([])
            );
            let history = peer
                .command(json!({"cmd":"read_stream","stream_id":"session-a"}))
                .await;
            assert_eq!(history["resp"], "error"); // No synthetic history to carry controls.
            peer.hub.close();
        })
        .await;
    }

    #[tokio::test]
    async fn native_permissions_reject_stale_routes_bad_decisions_and_wrong_session() {
        let root = Root::new();
        session_store::with_session_store_directory_for_test(root.0.clone(), async {
            let mut peer = MailboxPeer::new(&root).await;
            let waiter = peer.ask("session-a", "p").await;
            let approve = json!({"cmd":"confirm_tool","tool_id":"p"});
            device::set_remote_control_allowed(false).unwrap();
            assert_eq!(peer.command(approve.clone()).await["resp"], "error");
            assert_eq!(peer.invoke("list_pending_permission_requests", json!({})).await["ok"], false);
            device::set_remote_control_allowed(true).unwrap();
            peer.owner.service_connection_id += 1; // Not the currently authenticated socket.
            assert_eq!(peer.command(approve.clone()).await["resp"], "error");
            peer.owner.service_connection_id -= 1;
            for name in ["respond_permission", "respond_permission_batch"] {
                for args in [json!({"requestId":"p"}), json!({"requestId":"p","reply":"typo"}),
                    json!({"sessionId":"session-b","requestId":"p","reply":"always"})] {
                    assert_eq!(peer.invoke(name, args).await["ok"], false);
                }
            }
            assert_eq!(peer.command(json!({"cmd":"confirm_tool","tool_id":"p","updated_input":{"path":"other"}})).await["resp"], "error");
            assert!(!waiter.is_finished());
            assert!(peer.manager.permission_broker().list_grants("session-a").is_empty());
            let reject = peer.command(json!({"cmd":"reject_tool","tool_id":"p","reason":"not approved"})).await;
            assert_eq!(reject["resp"], "interaction_accepted");
            assert!(matches!(waiter.await.unwrap(), flint_kernel::ApprovalDecision::Deny(s) if s == "not approved"));
            assert_eq!(peer.command(approve.clone()).await["resp"], "error");
            let confirmed = peer.ask("session-a", "q").await;
            assert_eq!(peer.command(json!({"cmd":"confirm_tool","tool_id":"q"})).await["resp"], "interaction_accepted");
            assert!(matches!(confirmed.await.unwrap(), flint_kernel::ApprovalDecision::Allow));

            let dropped = peer.ask("session-a", "aborted").await;
            dropped.abort();
            assert!(dropped.await.unwrap_err().is_cancelled());
            assert_eq!(peer.invoke("respond_permission", json!({"requestId":"aborted","reply":"always"})).await["ok"], false);
            assert!(peer.manager.permission_broker().list_grants("session-a").is_empty());
            peer.hub.close();
        }).await;
    }

    #[tokio::test]
    async fn encrypted_permission_reply_reaches_kernel_without_desktop_events() {
        use openbitfun_core::service::remote_connect::{
            encryption, relay_client::PeerEncodingOffer,
        };

        let root = Root::new();
        session_store::with_session_store_directory_for_test(root.0.clone(), async {
            let mut peer = MailboxPeer::new(&root).await;
            let waiter = peer.ask("session-a", "wire").await;

            // Only the peer key directory is mocked. Feed the encrypted relay
            // payload through the same decrypt, owner check and dispatcher as WS.
            let public = encryption::KeyPair::generate().public_key_base64();
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let app = axum::Router::new().route("/api/devices/peer/key",
                axum::routing::get(move || async move {
                    axum::Json(json!({"device_id":"peer","public_key":public}))
                }));
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let ctx = LiveAccountContext {
                session: AccountSession::new("fixture".into(), "user".into(), [19;32]),
                generation: peer.owner.account_generation, relay_url: url,
            };
            let pair_key = ctx.session.peer_message_key(&ctx.relay_url, "peer").await.unwrap();
            let (data, nonce) = encryption::encrypt_to_base64(&pair_key, &json!({
                "cmd":"host_invoke","command":"respond_permission_batch",
                "args":{"request":{"sessionId":"session-a","requestId":"wire","reply":"reject","feedback":"from peer"}}
            }).to_string()).unwrap();
            peer.bridge.handle_encrypted_device_message(&peer.owner, &ctx, "peer", "rpc",
                PeerEncodingOffer::Controller(false), &data, &nonce, Some(&mut peer.feed)).await;
            let decision = tokio::time::timeout(Duration::from_secs(3), waiter).await.unwrap().unwrap();
            assert!(matches!(decision, flint_kernel::ApprovalDecision::Deny(s) if s == "from peer"));
            assert!(peer.manager.permission_broker().pending_requests(None).is_empty());
            peer.hub.close();
            server.abort();
            let _ = server.await;
        }).await;
    }

    #[test]
    fn catalog_permission_hint_is_source_fenced_not_bound_to_a_transcript_lease() {
        let hint = json!({"sessionId":"session","permissionsRevision":42});
        let catalog = tag_stream_delivery(
            HOST_CATALOG_ID,
            SESSION_INTERACTION_CHANGED_EVENT,
            hint.clone(),
            "host",
            "catalog-lease",
        );
        assert_eq!(catalog[PEER_EVENT_SOURCE_KEY], "host");
        assert!(catalog.get("subscriptionId").is_none());
        let session = tag_stream_delivery(
            "session",
            SESSION_INTERACTION_CHANGED_EVENT,
            hint,
            "host",
            "session-lease",
        );
        assert_eq!(session["subscriptionId"], "session-lease");
    }

    struct Reader(Arc<HostStreamHub>);
    #[async_trait::async_trait]
    impl StreamTransport for Reader {
        async fn read_stream(&self, request: StreamReadRequest) -> anyhow::Result<StreamPage> {
            self.0.read("reader", &request)
        }
        async fn unsubscribe_stream(&self, id: &str) -> anyhow::Result<()> {
            self.0.unsubscribe("reader", id);
            Ok(())
        }
    }

    async fn revocation_request(listener: &TcpListener) -> TcpStream {
        let (socket, _) = listener.accept().await.unwrap();
        let mut socket = BufReader::new(socket);
        let mut request = String::new();
        while !request.ends_with("\r\n\r\n") {
            assert!(socket.read_line(&mut request).await.unwrap() > 0);
        }
        assert!(request.starts_with("POST /api/auth/logout "));
        assert!(request
            .to_ascii_lowercase()
            .contains("authorization: bearer fixture-token\r\n"));
        socket.into_inner()
    }

    #[tokio::test]
    async fn logout_retires_routing_and_readers_before_publication_and_restart() {
        let root = Root::new();
        session_store::with_session_store_directory_for_test(root.0.clone(), tokio::time::timeout(
            Duration::from_secs(30), async {
                let events = DaemonEventBus::new(32);
                let bridge = root.bridge();
                bridge.start_with_events(events.clone());
                let identity = Arc::new(AccountIdentityStore::new(root.0.join("identity.json")));
                identity.set_identity(serde_json::from_value(json!({
                    "user": {"githubId":1,"login":"fixture","avatarUrl":""}
                })).unwrap(), &events).await.unwrap();
                let transaction = identity.start_github_auth().await;
                let mut router = DaemonRouter::new();
                register_system_commands(&mut router, identity.clone());
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let relay = format!("http://{}", listener.local_addr().unwrap());
                let session = AccountSession::new("fixture-token".into(), "fixture".into(), [1;32]);
                session_store::save_session(&session.token, &session.user_id, &session.master_key, &relay).unwrap();
                session_store::save_credential_hint("fixture", &relay);
                let generation = bridge.current_generation();
                *bridge.account.write().await = Some(LiveAccountContext { session: session.clone(), relay_url: relay, generation });
                *bridge.routing_owner.write().await = Some(RoutingOwner {
                    account_generation: generation, account_token: session.token.clone(), service_connection_id: 1, serves_device: true,
                });
                bridge.attached_controllers.lock().await.insert("reader".into());

                // Track a real reader lease and a socket owned by the routing
                // worker. The transport-owner tests also exercise a full WS/RPC
                // handshake and verify release of its independent driver.
                let route = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let mut local = TcpStream::connect(route.local_addr().unwrap()).await.unwrap();
                let (mut remote, _) = route.accept().await.unwrap();
                *bridge.routing_task.lock().await = Some(tokio::spawn(async move { let _ = local.read_u8().await; }));
                let (notify, _rx) = mpsc::unbounded_channel();
                let hub = HostStreamHub::start(Arc::new(DaemonHostStreamNotifier { tx: notify }));
                let reader = HostStreamSubscriber::start_with_transport(
                    Arc::new(Reader(hub.clone())), session.stream_hints(), "peer".into(), "s".into(),
                    Arc::new(|_| Ok(())), Arc::new(|_| {}),
                ).await.unwrap();
                let pending_read = reader.load_older();
                bridge.live_subscriptions.lock().await.insert("sub".into(), reader);
                let stale = session.peer_message_guard();
                let mut rx = events.subscribe();
                let ordering = async {
                    let mut socket = revocation_request(&listener).await;
                    assert_eq!(remote.read(&mut [0;1]).await.unwrap(), 0, "routing socket was still open");
                    assert!(stale(false).is_err());
                    assert!(pending_read.await.is_err());
                    assert_ne!(generation, bridge.current_generation());
                    assert!(bridge.routing_owner.read().await.is_none());
                    assert!(bridge.attached_controllers.lock().await.is_empty());
                    assert!(bridge.live_subscriptions.lock().await.is_empty());
                    assert!(session_store::load_session().unwrap().is_none());
                    assert!(AccountIdentityStore::new(identity.path().into()).status().await.logged_in);
                    assert!(rx.try_recv().is_err(), "signed-out was published before revocation finished");
                    socket.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
                };
                let (result, ()) = tokio::join!(router.dispatch("account_logout", json!({}), events.clone()), ordering);
                assert!(result.error.unwrap().message.contains("did not confirm"));
                assert_eq!(rx.recv().await.unwrap().event, ACCOUNT_DEVICE_PRESENCE_EVENT);
                assert_eq!(rx.recv().await.unwrap().payload["status"], "signed-out");
                assert_eq!(rx.recv().await.unwrap().payload, json!({"logged_in":false, "revocation_pending":true}));
                assert!(session_store::load_credential_hint().is_none());
                assert!(!AccountIdentityStore::new(identity.path().into()).status().await.logged_in);
                assert!(identity.poll_github_auth(&transaction.transaction_id, &events).await.is_err());
                assert!(!bridge.restore_at_generation(generation).await);

                let restarted = root.bridge();
                let (restored, ()) = tokio::join!(restarted.try_restore_persisted_session(), async {
                    revocation_request(&listener).await.write_all(b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
                });
                assert!(!restored);
                assert!(!restarted.is_connected().await && !restarted.is_authenticated().await);
                assert!(restarted.routing_task.lock().await.is_none());
                assert!(!root.0.join("pending_revocations.enc").exists());
                hub.close();
            }
        )).await.unwrap();
    }

    #[tokio::test]
    async fn signout_drains_a_subscription_that_has_not_received_its_first_page() {
        let root = Root::new();
        session_store::with_session_store_directory_for_test(
            root.0.clone(),
            tokio::time::timeout(Duration::from_secs(20), async {
                let events = DaemonEventBus::new(8);
                let bridge = root.bridge();
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let relay = format!("http://{}", listener.local_addr().unwrap());
                let session = AccountSession::new("fixture".into(), "fixture".into(), [5; 32]);
                *bridge.account.write().await = Some(LiveAccountContext {
                    session,
                    relay_url: relay,
                    generation: bridge.current_generation(),
                });
                let open =
                    bridge.subscribe_session_if_live("peer".into(), "session".into(), events);
                let stop = async {
                    // Cold RPC is now waiting on its real WS upgrade / peer key.
                    // Don't complete the handshake or supply a first page.
                    let (_socket, _) = listener.accept().await.unwrap();
                    assert!(bridge.live_subscriptions.lock().await.is_empty());
                    bridge
                        .sign_out(false, |_| {
                            assert!(bridge.opening_readers.try_write().is_ok());
                            Ok(())
                        })
                        .await
                        .unwrap();
                };
                let (reader, ()) = tokio::join!(open, stop);
                assert!(reader.is_err());
                assert!(bridge.live_subscriptions.lock().await.is_empty());
            }),
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn restore_does_not_dial_retired_lan_or_plaintext_accounts() {
        let root = Root::new();
        session_store::with_session_store_directory_for_test(root.0.clone(), async {
            let events = DaemonEventBus::new(32);
            let mut rx = events.subscribe();
            let bridge = root.bridge();
            bridge.start_with_events(events);
            for url in [
                "https://remote.openbitfun.com/relay",
                "http://127.0.0.1:9700",
                "http://custom.invalid:8080",
            ] {
                session_store::save_session("old", "user", &[2; 32], url).unwrap();
                session_store::save_credential_hint("preserved", url);
                assert!(!bridge.try_restore_persisted_session().await);
                assert!(bridge.is_token_expired());
                assert!(
                    bridge.service.read().await.is_none(),
                    "a transport was initialized"
                );
                assert_eq!(
                    rx.recv().await.unwrap().payload["reason"],
                    "relay_reauthentication_required"
                );
                assert_eq!(
                    session_store::load_credential_hint().unwrap().username,
                    "preserved"
                );
                assert_eq!(
                    session_store::load_session_detailed()
                        .unwrap()
                        .unwrap()
                        .relay_url,
                    url
                );
            }
        })
        .await;
    }

    #[tokio::test]
    async fn restore_reports_reauthentication_only_for_a_permanent_socket_refusal() {
        let root = Root::new();
        session_store::with_session_store_directory_for_test(root.0.clone(), async {
            device::set_remote_control_allowed(false).unwrap();
            for (status, permanent) in [
                ("401 Unauthorized", true),
                ("503 Service Unavailable", false),
            ] {
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let relay = format!("http://{}", listener.local_addr().unwrap());
                session_store::save_session("fixture", "user", &[3; 32], &relay).unwrap();
                let bridge = root.bridge();
                let events = DaemonEventBus::new(16);
                let mut inbox = events.subscribe();
                bridge.start_with_events(events.clone());
                let refuse = async {
                    let (socket, _) = listener.accept().await.unwrap();
                    let mut socket = BufReader::new(socket);
                    let mut headers = String::new();
                    while !headers.ends_with("\r\n\r\n") {
                        assert!(socket.read_line(&mut headers).await.unwrap() > 0);
                    }
                    assert!(headers.starts_with("GET /v1/updates/"), "{headers}");
                    socket
                        .get_mut()
                        .write_all(
                            format!(
                        "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                            .as_bytes(),
                        )
                        .await
                        .unwrap();
                };
                let (restored, ()) = tokio::time::timeout(Duration::from_secs(10), async {
                    tokio::join!(bridge.try_restore_persisted_session(), refuse)
                })
                .await
                .unwrap();
                assert_eq!(restored, !permanent);
                assert_eq!(bridge.is_token_expired(), permanent);
                assert!(!bridge.is_connected().await);
                assert_eq!(session_store::load_session().unwrap().is_none(), permanent);
                let mut expired_event = false;
                while let Ok(event) = inbox.try_recv() {
                    expired_event |= event.event == ACCOUNT_LOGIN_STATE_EVENT
                        && event.payload["reason"] == "session_expired";
                }
                assert_eq!(expired_event, permanent);
                bridge.shutdown().await;
            }
            assert!(
                !root.0.join("relay-routing").exists(),
                "controller opened a machine routing lease"
            );
        })
        .await;
    }

    #[tokio::test]
    async fn setting_failure_reaches_bridge_caller_and_cannot_authorize_registration() {
        let root = Root::new();
        let bridge = root.bridge();
        session_store::with_session_store_directory_for_test(root.0.clone(), async {
            let marker = root.0.join("device_identity.remote-control-disabled");
            std::fs::create_dir(&marker).unwrap();
            assert!(bridge.set_remote_control_allowed(false).await.is_err());
            assert!(DaemonRelayBridge::host_registration_priority().is_none());
            assert!(bridge.set_remote_control_allowed(true).await.is_err());
        })
        .await;
        session_store::with_session_store_directory_for_test(
            root.0.join("invalid\0directory"),
            async {
                assert!(device::remote_control_allowed().is_err());
                assert!(DaemonRelayBridge::host_registration_priority().is_none());
            },
        )
        .await;
    }
}

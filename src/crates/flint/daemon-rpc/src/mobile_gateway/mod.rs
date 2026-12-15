//! Flint Mobile Gateway (`mobile_gateway`) for `flint-daemon-rpc`.
//!
//! Provides:
//! - 6 Desktop Control RPCs (`mobile_gateway_*`) aligned with `docs/mobile/desktop-control-rpc-v1.md`
//! - `mobile-gateway://status-changed` event emission on `DaemonEventBus`
//! - Dual-mode transport: L1 LAN Direct WS (`/mobile/v1`) + L2 Relay Outbound Tunnel
//! - 14 aggregated `mobile/v1` E2EE JSON-RPC methods & 5 normalized sequenced events

pub mod events;
pub mod facade;
pub mod session;
pub mod store;
pub mod transport;

use std::collections::HashMap;
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering},
    Arc, OnceLock, RwLock,
};
use std::time::Duration;

use flint_mobile_protocol::{
    now_unix_secs, random_pair_token_hex, PairingEndpoints, PairingQrPayload, PAIRING_QR_VERSION,
};
use qrcode::{render::svg, QrCode};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::json;
use tokio::sync::{mpsc, watch, Mutex};
use tokio::task::JoinHandle;

use crate::config::unwrap_request;
use crate::{DaemonEventBus, DaemonRouter};

use self::events::MobileEventHub;
use self::session::{ActiveClientHandle, ClientOutbound, ClientSubscription, ClientTransportKind};
use self::store::MobileGatewayStore;
use self::transport::{
    discover_lan_urls, start_lan_server, start_relay_client, LanServerHandle, RelayClientHandle,
};

/// Desktop UI status-change event emitted on `DaemonEventBus`.
pub const MOBILE_GATEWAY_STATUS_CHANGED_EVENT: &str = "mobile-gateway://status-changed";

// ============================================================================
// Desktop Control DTOs (strictly aligned with desktop-control-rpc-v1.md)
// ============================================================================

/// Trusted mobile device summary returned to Desktop UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustedMobileDevice {
    pub client_id: String,
    pub client_name: String,
    pub paired_at: i64,
    pub last_seen_at: i64,
    pub online: bool,
    pub transport: Option<ClientTransportKind>,
}

/// Live gateway status snapshot returned by `mobile_gateway_status`,
/// `mobile_gateway_configure`, and `mobile-gateway://status-changed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileGatewayStatus {
    pub enabled: bool,
    pub lan_listening: bool,
    pub lan_port: u16,
    pub lan_urls: Vec<String>,
    pub relay_url: Option<String>,
    pub relay_connected: bool,
    pub host_id: String,
    pub host_name: String,
    pub connected_client_ids: Vec<String>,
    pub trusted_devices: Vec<TrustedMobileDevice>,
    pub last_error: Option<String>,
}

/// Pairing QR code payload returned by `mobile_gateway_create_pairing_qr`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobilePairingQrResult {
    pub qr_uri: String,
    pub qr_svg: String,
    pub pair_token: String,
    pub expires_at: i64,
    pub lan_urls: Vec<String>,
    pub relay_url: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfigureGatewayRequest {
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default, alias = "lan_port")]
    lan_port: Option<u16>,
    #[serde(
        default,
        alias = "relay_url",
        deserialize_with = "deserialize_double_option"
    )]
    relay_url: Option<Option<String>>,
    #[serde(default, alias = "host_name")]
    host_name: Option<String>,
}

fn deserialize_double_option<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Some(Option::<String>::deserialize(deserializer)?))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreatePairingQrRequest {
    #[serde(default, alias = "ttl_secs")]
    ttl_secs: Option<u64>,
    #[serde(default, alias = "include_relay")]
    include_relay: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevokeDeviceRequest {
    #[serde(alias = "client_id")]
    client_id: String,
}

// ============================================================================
// MobileGatewayManager
// ============================================================================

struct RuntimeHandles {
    lan: Option<LanServerHandle>,
    relay: Option<RelayClientHandle>,
    relay_url_running: Option<String>,
}

/// Owns the persistent store, dual-mode transports, live client table, and event hub.
pub struct MobileGatewayManager {
    app_version: &'static str,
    store: MobileGatewayStore,
    event_hub: Arc<MobileEventHub>,
    router: OnceLock<Arc<DaemonRouter>>,
    events: RwLock<Option<DaemonEventBus>>,

    next_conn_id: AtomicU64,
    active_clients: RwLock<HashMap<String, ActiveClientHandle>>,
    lan_listening: AtomicBool,
    bound_lan_port: AtomicU16,
    relay_connected: AtomicBool,
    last_error: RwLock<Option<String>>,

    runtime_lock: Mutex<RuntimeHandles>,
    bg_shutdown_tx: watch::Sender<bool>,
    bg_tasks: Mutex<Vec<JoinHandle<()>>>,
}

impl MobileGatewayManager {
    /// Create a new gateway manager backed by `<user_data_dir>/mobile_gateway/`.
    pub fn new(user_data_dir: impl AsRef<Path>, app_version: &'static str) -> Self {
        let (bg_shutdown_tx, _) = watch::channel(false);
        let store = MobileGatewayStore::open(user_data_dir);
        let initial_port = store.config().lan_port;
        Self {
            app_version,
            store,
            event_hub: Arc::new(MobileEventHub::new()),
            router: OnceLock::new(),
            events: RwLock::new(None),
            next_conn_id: AtomicU64::new(1),
            active_clients: RwLock::new(HashMap::new()),
            lan_listening: AtomicBool::new(false),
            bound_lan_port: AtomicU16::new(initial_port),
            relay_connected: AtomicBool::new(false),
            last_error: RwLock::new(None),
            runtime_lock: Mutex::new(RuntimeHandles {
                lan: None,
                relay: None,
                relay_url_running: None,
            }),
            bg_shutdown_tx,
            bg_tasks: Mutex::new(Vec::new()),
        }
    }

    pub(crate) fn app_version(&self) -> &'static str {
        self.app_version
    }

    pub(crate) fn store(&self) -> &MobileGatewayStore {
        &self.store
    }

    pub(crate) fn event_hub(&self) -> &Arc<MobileEventHub> {
        &self.event_hub
    }

    pub fn host_id(&self) -> String {
        self.store.identity().device_id()
    }

    pub fn host_name(&self) -> String {
        self.store.resolved_host_name()
    }

    /// Attach the live router & event bus, start the `DaemonEventBus` normalizer loop,
    /// and auto-start transports ONLY if persisted config has `enabled: true`.
    pub fn start_with_router(self: &Arc<Self>, router: &Arc<DaemonRouter>, events: DaemonEventBus) {
        let _ = self.router.set(Arc::clone(router));
        {
            let mut guard = self.events.write().unwrap_or_else(|p| p.into_inner());
            *guard = Some(events.clone());
        }

        // 1. DaemonEventBus -> MobileEventHub normalizer + fanout to live mobile clients
        let gw_ev = Arc::clone(self);
        let mut daemon_rx = events.subscribe();
        let mut bg_shutdown_ev = self.bg_shutdown_tx.subscribe();
        let mut hub_rx = self.event_hub.subscribe();
        let ev_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = bg_shutdown_ev.changed() => {
                        if *bg_shutdown_ev.borrow() {
                            break;
                        }
                    }
                    recv = daemon_rx.recv() => {
                        match recv {
                            Ok(env) => gw_ev.event_hub.ingest_daemon_event(&env),
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        }
                    }
                    mobile_ev = hub_rx.recv() => {
                        match mobile_ev {
                            Ok(ev) => gw_ev.fanout_mobile_event(&ev),
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        }
                    }
                }
            }
        });

        // 2. Periodic heartbeat (30s, only while at least one mobile client is connected)
        let gw_hb = Arc::clone(self);
        let mut bg_shutdown_hb = self.bg_shutdown_tx.subscribe();
        let hb_task = tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(30));
            interval.tick().await;
            loop {
                tokio::select! {
                    _ = bg_shutdown_hb.changed() => {
                        if *bg_shutdown_hb.borrow() {
                            break;
                        }
                    }
                    _ = interval.tick() => {
                        let has_clients = !gw_hb
                            .active_clients
                            .read()
                            .unwrap_or_else(|p| p.into_inner())
                            .is_empty();
                        if has_clients {
                            gw_hb.event_hub.emit_heartbeat(&gw_hb.host_id());
                        }
                    }
                }
            }
        });

        let gw_tasks = Arc::clone(self);
        tokio::spawn(async move {
            let mut tasks = gw_tasks.bg_tasks.lock().await;
            tasks.push(ev_task);
            tasks.push(hb_task);
        });

        // Auto-start transports ONLY if explicitly enabled in persisted config.
        if self.store.config().enabled {
            let gw = Arc::clone(self);
            tokio::spawn(async move {
                let _ = gw.reconcile_transports().await;
            });
        }
    }

    /// Gracefully stop LAN listener, Relay outbound tunnel, and background tasks.
    pub async fn shutdown(&self) {
        let _ = self.bg_shutdown_tx.send(true);
        let _ = self.disconnect_all_clients();

        let (lan, relay) = {
            let mut rt = self.runtime_lock.lock().await;
            rt.relay_url_running = None;
            (rt.lan.take(), rt.relay.take())
        };
        if let Some(lan) = lan {
            lan.stop().await;
        }
        if let Some(relay) = relay {
            relay.stop().await;
        }
        self.lan_listening.store(false, Ordering::Release);
        self.relay_connected.store(false, Ordering::Release);

        let tasks: Vec<JoinHandle<()>> = {
            let mut guard = self.bg_tasks.lock().await;
            std::mem::take(&mut *guard)
        };
        for task in tasks {
            let _ = tokio::time::timeout(Duration::from_secs(1), task).await;
        }
    }

    /// Build the current `MobileGatewayStatus` snapshot.
    pub fn status(&self) -> MobileGatewayStatus {
        let cfg = self.store.config();
        let lan_listening = self.lan_listening.load(Ordering::Acquire);
        let active_port = if lan_listening {
            self.bound_lan_port.load(Ordering::Acquire)
        } else {
            cfg.lan_port
        };
        let lan_urls = if lan_listening {
            discover_lan_urls(active_port)
        } else {
            Vec::new()
        };

        let active_snapshot: HashMap<String, ClientTransportKind> = self
            .active_clients
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .map(|(cid, h)| (cid.clone(), h.transport))
            .collect();

        let mut connected_client_ids: Vec<String> = active_snapshot.keys().cloned().collect();
        connected_client_ids.sort();

        let trusted_devices = self
            .store
            .list_trusted_devices()
            .into_iter()
            .map(|rec| {
                let transport = active_snapshot.get(&rec.client_id).copied();
                TrustedMobileDevice {
                    client_id: rec.client_id,
                    client_name: rec.client_name,
                    paired_at: rec.paired_at,
                    last_seen_at: rec.last_seen_at,
                    online: transport.is_some(),
                    transport,
                }
            })
            .collect();

        let last_error = self
            .last_error
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone();

        MobileGatewayStatus {
            enabled: cfg.enabled,
            lan_listening,
            lan_port: active_port,
            lan_urls,
            relay_url: cfg.relay_url,
            relay_connected: self.relay_connected.load(Ordering::Acquire),
            host_id: self.host_id(),
            host_name: self.host_name(),
            connected_client_ids,
            trusted_devices,
            last_error,
        }
    }

    pub fn emit_status_changed(&self) {
        let maybe_bus = self
            .events
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        if let Some(bus) = maybe_bus {
            if let Ok(payload) = serde_json::to_value(self.status()) {
                bus.emit(MOBILE_GATEWAY_STATUS_CHANGED_EVENT, payload);
            }
        }
    }

    pub(crate) fn set_relay_connected(&self, connected: bool, error: Option<String>) {
        let prev = self.relay_connected.swap(connected, Ordering::AcqRel);
        let err_changed = {
            let mut guard = self.last_error.write().unwrap_or_else(|p| p.into_inner());
            let changed = *guard != error;
            *guard = error;
            changed
        };
        if prev != connected || err_changed {
            self.emit_status_changed();
        }
    }

    pub(crate) fn register_active_client(
        &self,
        client_id: String,
        transport: ClientTransportKind,
        cipher: flint_mobile_protocol::SessionCipher,
        tx: mpsc::Sender<ClientOutbound>,
    ) -> u64 {
        let conn_id = self.next_conn_id.fetch_add(1, Ordering::Relaxed) + 1;
        let handle = ActiveClientHandle {
            conn_id,
            transport,
            cipher,
            subscription: Arc::new(RwLock::new(None)),
            tx,
        };
        let prev = {
            let mut guard = self
                .active_clients
                .write()
                .unwrap_or_else(|p| p.into_inner());
            guard.insert(client_id, handle)
        };
        if let Some(old) = prev {
            let _ = old
                .tx
                .try_send(ClientOutbound::Disconnect("replaced_by_new_connection"));
        }
        self.emit_status_changed();
        conn_id
    }

    pub(crate) fn unregister_active_client(&self, client_id: &str, conn_id: u64) {
        let removed = {
            let mut guard = self
                .active_clients
                .write()
                .unwrap_or_else(|p| p.into_inner());
            if guard.get(client_id).is_some_and(|h| h.conn_id == conn_id) {
                guard.remove(client_id).is_some()
            } else {
                false
            }
        };
        if removed {
            self.emit_status_changed();
        }
    }

    pub(crate) fn set_client_subscription(&self, client_id: &str, sub: ClientSubscription) {
        let guard = self
            .active_clients
            .read()
            .unwrap_or_else(|p| p.into_inner());
        if let Some(client) = guard.get(client_id) {
            let mut sub_guard = client
                .subscription
                .write()
                .unwrap_or_else(|p| p.into_inner());
            *sub_guard = Some(sub);
        }
    }

    fn fanout_mobile_event(&self, ev: &events::SequencedMobileEvent) {
        let handles: Vec<ActiveClientHandle> = self
            .active_clients
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .values()
            .cloned()
            .collect();
        for handle in handles {
            handle.try_push_event(ev);
        }
    }

    /// Reconcile live LAN listener & Relay outbound tunnel against persisted config.
    pub async fn reconcile_transports(self: &Arc<Self>) -> MobileGatewayStatus {
        let cfg = self.store.config();
        let router = self.router.get().cloned();
        let events = self
            .events
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone();

        let mut rt = self.runtime_lock.lock().await;
        let mut last_err: Option<String> = None;

        if !cfg.enabled {
            if let Some(lan) = rt.lan.take() {
                lan.stop().await;
            }
            if let Some(relay) = rt.relay.take() {
                relay.stop().await;
            }
            rt.relay_url_running = None;
            self.lan_listening.store(false, Ordering::Release);
            self.relay_connected.store(false, Ordering::Release);
            self.bound_lan_port.store(cfg.lan_port, Ordering::Release);
            drop(rt);
            let _ = self.disconnect_all_clients();
            *self.last_error.write().unwrap_or_else(|p| p.into_inner()) = None;
            self.emit_status_changed();
            return self.status();
        }

        // Ensure LAN listener matches requested port (if port == 0, keep existing bound port if already running).
        let need_lan_restart = match rt.lan.as_ref() {
            None => true,
            Some(existing) => cfg.lan_port != 0 && existing.bound_port != cfg.lan_port,
        };
        if need_lan_restart {
            if let Some(old_lan) = rt.lan.take() {
                old_lan.stop().await;
                self.lan_listening.store(false, Ordering::Release);
            }
            if let (Some(router_ref), Some(events_ref)) = (router.clone(), events.clone()) {
                match start_lan_server(cfg.lan_port, Arc::clone(self), router_ref, events_ref).await
                {
                    Ok(handle) => {
                        self.bound_lan_port
                            .store(handle.bound_port, Ordering::Release);
                        self.lan_listening.store(true, Ordering::Release);
                        rt.lan = Some(handle);
                    }
                    Err(err) => {
                        self.lan_listening.store(false, Ordering::Release);
                        last_err = Some(err);
                    }
                }
            } else {
                last_err = Some("Daemon router is not initialized yet".to_string());
            }
        }

        // Reconcile Relay outbound client
        let desired_relay = cfg
            .relay_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if rt.relay_url_running != desired_relay {
            if let Some(old_relay) = rt.relay.take() {
                old_relay.stop().await;
            }
            self.relay_connected.store(false, Ordering::Release);
            rt.relay_url_running = desired_relay.clone();
            if let Some(url) = desired_relay {
                if let (Some(router_ref), Some(events_ref)) = (router, events) {
                    let handle = start_relay_client(url, Arc::clone(self), router_ref, events_ref);
                    rt.relay = Some(handle);
                }
            }
        }

        drop(rt);
        *self.last_error.write().unwrap_or_else(|p| p.into_inner()) = last_err;
        self.emit_status_changed();
        self.status()
    }

    /// Generate a fresh one-time pairing QR code URI & self-contained SVG.
    pub fn create_pairing_qr(
        &self,
        ttl_secs: Option<u64>,
        include_relay: bool,
    ) -> Result<MobilePairingQrResult, String> {
        let status = self.status();
        if !status.enabled {
            return Err(
                "Mobile gateway is disabled; enable it via mobile_gateway_configure({ enabled: true }) first"
                    .to_string(),
            );
        }

        let ttl = ttl_secs.unwrap_or(300).clamp(30, 3600) as i64;
        let expires_at = now_unix_secs() + ttl;
        let pair_token = random_pair_token_hex();
        self.store
            .register_pair_token(pair_token.clone(), expires_at);

        let relay_url = if include_relay {
            status.relay_url.clone()
        } else {
            None
        };
        let lan_urls = status.lan_urls.clone();

        let payload = PairingQrPayload {
            v: PAIRING_QR_VERSION,
            host_id: status.host_id,
            host_name: status.host_name,
            host_x25519: self.store.identity().x25519_public_b64u(),
            pair_token: pair_token.clone(),
            exp: expires_at,
            endpoints: PairingEndpoints {
                lan: lan_urls.clone(),
                relay: relay_url.clone(),
            },
        };

        let qr_uri = payload
            .to_uri()
            .map_err(|err| format!("Failed to encode pairing QR URI: {err}"))?;
        let qr_code = QrCode::new(qr_uri.as_bytes())
            .map_err(|err| format!("Failed to render pairing QR matrix: {err}"))?;
        let qr_svg = qr_code
            .render::<svg::Color>()
            .min_dimensions(240, 240)
            .dark_color(svg::Color("#111111"))
            .light_color(svg::Color("#ffffff"))
            .build();

        Ok(MobilePairingQrResult {
            qr_uri,
            qr_svg,
            pair_token,
            expires_at,
            lan_urls,
            relay_url,
        })
    }

    /// Revoke trust for `client_id` and immediately disconnect any live session.
    pub fn revoke_device(&self, client_id: &str) -> Result<bool, String> {
        let trimmed = client_id.trim();
        if trimmed.is_empty() {
            return Err("Missing 'clientId' parameter".to_string());
        }
        let revoked = self.store.revoke_trusted_device(trimmed)?;
        let active = {
            let mut guard = self
                .active_clients
                .write()
                .unwrap_or_else(|p| p.into_inner());
            guard.remove(trimmed)
        };
        if let Some(handle) = active {
            let _ = handle
                .tx
                .try_send(ClientOutbound::Disconnect("device_revoked"));
        }
        self.emit_status_changed();
        Ok(revoked)
    }

    /// Disconnect all currently active mobile client sessions.
    pub fn disconnect_all_clients(&self) -> usize {
        let handles: Vec<ActiveClientHandle> = {
            let mut guard = self
                .active_clients
                .write()
                .unwrap_or_else(|p| p.into_inner());
            guard.drain().map(|(_, h)| h).collect()
        };
        let count = handles.len();
        for handle in handles {
            let _ = handle
                .tx
                .try_send(ClientOutbound::Disconnect("disconnected_by_host"));
        }
        if count > 0 {
            self.emit_status_changed();
        }
        count
    }
}

// ============================================================================
// DaemonRouter Registration (6 Desktop Control RPCs)
// ============================================================================

/// Register the 6 `mobile_gateway_*` desktop control RPC commands on `router`.
pub fn register_mobile_gateway_commands(
    router: &mut DaemonRouter,
    manager: Arc<MobileGatewayManager>,
) {
    // 1. mobile_gateway_status
    {
        let mgr = Arc::clone(&manager);
        router.register("mobile_gateway_status", move |_params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                serde_json::to_value(mgr.status())
                    .map_err(|err| format!("Failed to serialize mobile_gateway_status: {err}"))
            }
        });
    }

    // 2. mobile_gateway_configure
    {
        let mgr = Arc::clone(&manager);
        router.register("mobile_gateway_configure", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req_val = unwrap_request(&params);
                let patch: ConfigureGatewayRequest = if req_val.is_null() {
                    ConfigureGatewayRequest::default()
                } else {
                    serde_json::from_value(req_val.clone())
                        .map_err(|err| format!("Invalid mobile_gateway_configure params: {err}"))?
                };

                mgr.store.update_config(|cfg| {
                    if let Some(enabled) = patch.enabled {
                        cfg.enabled = enabled;
                    }
                    if let Some(port) = patch.lan_port {
                        cfg.lan_port = port;
                    }
                    if let Some(relay_patch) = patch.relay_url {
                        cfg.relay_url = relay_patch
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty());
                    }
                    if let Some(host_name) = patch.host_name {
                        let trimmed = host_name.trim().to_string();
                        cfg.host_name = (!trimmed.is_empty()).then_some(trimmed);
                    }
                })?;

                let status = mgr.reconcile_transports().await;
                serde_json::to_value(status)
                    .map_err(|err| format!("Failed to serialize mobile_gateway_configure: {err}"))
            }
        });
    }

    // 3. mobile_gateway_create_pairing_qr
    {
        let mgr = Arc::clone(&manager);
        router.register(
            "mobile_gateway_create_pairing_qr",
            move |params, _events| {
                let mgr = Arc::clone(&mgr);
                async move {
                    let req_val = unwrap_request(&params);
                    let req: CreatePairingQrRequest = if req_val.is_null() {
                        CreatePairingQrRequest::default()
                    } else {
                        serde_json::from_value(req_val.clone()).map_err(|err| {
                            format!("Invalid mobile_gateway_create_pairing_qr params: {err}")
                        })?
                    };
                    let result =
                        mgr.create_pairing_qr(req.ttl_secs, req.include_relay.unwrap_or(true))?;
                    serde_json::to_value(result).map_err(|err| {
                        format!("Failed to serialize mobile_gateway_create_pairing_qr: {err}")
                    })
                }
            },
        );
    }

    // 4. mobile_gateway_list_devices
    {
        let mgr = Arc::clone(&manager);
        router.register("mobile_gateway_list_devices", move |_params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let devices = mgr.status().trusted_devices;
                Ok(json!({ "devices": devices }))
            }
        });
    }

    // 5. mobile_gateway_revoke_device
    {
        let mgr = Arc::clone(&manager);
        router.register("mobile_gateway_revoke_device", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req_val = unwrap_request(&params);
                let req: RevokeDeviceRequest = serde_json::from_value(req_val.clone())
                    .map_err(|err| format!("Invalid mobile_gateway_revoke_device params: {err}"))?;
                let revoked = mgr.revoke_device(&req.client_id)?;
                Ok(json!({ "ok": true, "revoked": revoked }))
            }
        });
    }

    // 6. mobile_gateway_disconnect_all
    {
        let mgr = Arc::clone(&manager);
        router.register("mobile_gateway_disconnect_all", move |_params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let disconnected = mgr.disconnect_all_clients();
                Ok(json!({ "ok": true, "disconnected": disconnected }))
            }
        });
    }
}

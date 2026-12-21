//! Remote Connect service module.
//!
//! Provides account-authenticated Relay device routing with E2E encryption.

pub mod account_runtime;
pub mod lan;
mod permission_publication;
pub mod remote_server;

pub mod device {
    pub use openbitfun_services_integrations::remote_connect::device::*;
}

pub mod encryption {
    pub use openbitfun_services_integrations::remote_connect::encryption::*;
}

pub mod pairing {
    pub use openbitfun_services_integrations::remote_connect::pairing::*;
}

pub mod qr_generator {
    pub use openbitfun_services_integrations::remote_connect::qr_generator::*;
}

pub mod relay_client {
    pub use openbitfun_services_integrations::remote_connect::relay_client::*;
}

pub mod relay_failure {
    pub use openbitfun_services_integrations::remote_connect::relay_failure::*;
}

pub mod account {
    pub use openbitfun_services_integrations::remote_connect::account::*;
}

pub mod bot {
    pub use openbitfun_services_integrations::remote_connect::bot::*;
}

pub mod host_stream {
    pub use openbitfun_services_integrations::remote_connect::host_stream::*;
}

pub mod host_stream_subscriber {
    pub use openbitfun_services_integrations::remote_connect::host_stream_subscriber::*;
}

pub mod rpc_execution {
    pub use openbitfun_services_integrations::remote_connect::rpc_execution::*;
}

pub mod session_records {
    pub use openbitfun_services_integrations::remote_connect::session_records::*;
}

pub mod session_store {
    pub use openbitfun_services_integrations::remote_connect::session_store::*;
}

pub use account::{validate_relay_base_url, AccountClient, AccountSession, DelegateToken};
pub use device::DeviceIdentity;
pub use encryption::{decrypt_from_base64, encrypt_to_base64, KeyPair};
pub use pairing::PairingState;
pub use qr_generator::QrGenerator;
pub use relay_client::ensure_rustls_crypto_provider;
pub use relay_client::RelayClient;
pub use remote_server::RemoteServer;

use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::{Mutex, RwLock};

/// Supported connection methods.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionMethod {
    Lan {
        ip: Option<String>,
    },
    #[serde(rename = "openbitfun_server")]
    OpenBitFunServer,
}

/// Configuration for Remote Connect.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteConnectConfig {
    pub lan_port: u16,
    pub openbitfun_server_url: String,
    pub mobile_web_dir: Option<String>,
}

impl Default for RemoteConnectConfig {
    fn default() -> Self {
        Self {
            lan_port: 9700,
            openbitfun_server_url: openbitfun_product_domains::account::DEFAULT_RELAY_URL
                .to_string(),
            mobile_web_dir: None,
        }
    }
}

/// Result of starting a remote connection.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectionResult {
    pub method: ConnectionMethod,
    pub qr_data: Option<String>,
    pub qr_svg: Option<String>,
    pub qr_url: Option<String>,
    pub bot_pairing_code: Option<String>,
    pub bot_link: Option<String>,
    pub pairing_state: PairingState,
}

/// Unified Remote Connect service that orchestrates relay connection methods.
pub struct RemoteConnectService {
    config: RemoteConnectConfig,
    device_identity: DeviceIdentity,
    active_method: Arc<RwLock<Option<ConnectionMethod>>>,
    relay_lifecycle: Arc<Mutex<()>>,
    /// The single account-authenticated transport for every Relay endpoint.
    device_relay_client: Arc<RwLock<Option<Arc<RelayClient>>>>,
    host_stream_hub: Arc<RwLock<Option<Arc<host_stream::HostStreamHub>>>>,
    device_relay_lifecycle: Arc<Mutex<()>>,
    device_connection_generation: AtomicU64,
    active_device_connection_id: Arc<RwLock<Option<u64>>>,
    authenticated_device_id: Arc<RwLock<Option<String>>>,
    device_relay_url: Arc<RwLock<Option<String>>>,
    prepared_relay_url: Arc<RwLock<Option<String>>>,
    /// Latest online-device presence for the account (P2).
    online_devices: Arc<RwLock<Vec<relay_client::DevicePresenceEntry>>>,
}

enum AccountSocketStatus {
    Offline,
    Reconnecting(bool),
    Connected(bool),
}

impl AccountSocketStatus {
    fn from_state(state: relay_client::ConnectionState, serves_device: bool) -> Self {
        use relay_client::ConnectionState;
        match state {
            ConnectionState::Connected => Self::Connected(serves_device),
            ConnectionState::Reconnecting => Self::Reconnecting(serves_device),
            ConnectionState::Connecting
            | ConnectionState::Standby
            | ConnectionState::Disconnected => Self::Offline,
        }
    }

    fn connected_role(&self) -> Option<bool> {
        match self {
            Self::Connected(role) => Some(*role),
            _ => None,
        }
    }

    fn owned_role(&self) -> Option<bool> {
        match self {
            Self::Connected(role) | Self::Reconnecting(role) => Some(*role),
            Self::Offline => None,
        }
    }
}

impl RemoteConnectService {
    pub fn new(config: RemoteConnectConfig) -> Result<Self> {
        let device_identity = DeviceIdentity::from_current_machine()?;

        Ok(Self {
            config,
            device_identity,
            active_method: Arc::new(RwLock::new(None)),
            relay_lifecycle: Arc::new(Mutex::new(())),
            device_relay_client: Arc::new(RwLock::new(None)),
            host_stream_hub: Arc::new(RwLock::new(None)),
            device_relay_lifecycle: Arc::new(Mutex::new(())),
            device_connection_generation: AtomicU64::new(0),
            active_device_connection_id: Arc::new(RwLock::new(None)),
            authenticated_device_id: Arc::new(RwLock::new(None)),
            device_relay_url: Arc::new(RwLock::new(None)),
            prepared_relay_url: Arc::new(RwLock::new(None)),
            online_devices: Arc::new(RwLock::new(Vec::new())),
        })
    }

    pub fn device_identity(&self) -> &DeviceIdentity {
        &self.device_identity
    }

    pub async fn available_methods(&self) -> Vec<ConnectionMethod> {
        vec![
            ConnectionMethod::Lan { ip: None },
            ConnectionMethod::OpenBitFunServer,
        ]
    }

    /// Resolve the endpoint and start the local host only for LAN. Every
    /// endpoint subsequently uses account login and the same device transport.
    ///
    /// Preparing the endpoint this service already serves changes nothing, so
    /// asking for its invitation again never drops a connection.
    pub async fn prepare_relay(&self, method: &ConnectionMethod) -> Result<String> {
        let _lifecycle = self.relay_lifecycle.lock().await;
        device::require_remote_control()?;
        if self.active_method.read().await.as_ref() == Some(method) {
            if let Some(url) = self.prepared_relay_url.read().await.clone() {
                return Ok(url);
            }
        }
        let url = match method {
            ConnectionMethod::Lan { ip } => match ip {
                Some(ip) => lan::build_lan_relay_url_with_ip(self.config.lan_port, ip)?,
                None => lan::build_lan_relay_url(self.config.lan_port)?,
            },
            ConnectionMethod::OpenBitFunServer => self.config.openbitfun_server_url.clone(),
        };
        if matches!(method, ConnectionMethod::OpenBitFunServer)
            && self.active_method.read().await.is_none()
            && self.device_routing_serves(&url).await
        {
            *self.prepared_relay_url.write().await = Some(url.clone());
            *self.active_method.write().await = Some(method.clone());
            return Ok(url);
        }
        self.stop_relay_inner().await;
        if matches!(method, ConnectionMethod::Lan { .. }) {
            anyhow::bail!("Embedded LAN relay is disabled in this Flint desktop build");
        }
        *self.prepared_relay_url.write().await = Some(url.clone());
        *self.active_method.write().await = Some(method.clone());
        Ok(url)
    }

    /// Build an invitation for the authenticated route.
    pub async fn start(&self, method: ConnectionMethod) -> Result<ConnectionResult> {
        let _lifecycle = self.device_relay_lifecycle.lock().await;
        device::require_remote_control()?;
        let device_id = self
            .authenticated_device_id
            .read()
            .await
            .clone()
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "Sign in with GitHub and connect this device before creating an invitation"
                )
            })?;
        let relay_url = self
            .device_relay_url
            .read()
            .await
            .clone()
            .ok_or_else(|| anyhow::anyhow!("No authenticated relay connection"))?;
        // A restored device connection uses the endpoint base, while the
        // prepared endpoint also announces `?v=`; only the base identifies it.
        let prepared_relay_url = self
            .prepared_relay_url
            .read()
            .await
            .clone()
            .filter(|prepared| {
                openbitfun_product_domains::account::relay_endpoint_base(prepared)
                    == openbitfun_product_domains::account::relay_endpoint_base(&relay_url)
            });
        let Some(prepared_relay_url) = prepared_relay_url else {
            anyhow::bail!("Relay endpoint changed; start the connection again");
        };
        if self.active_method.read().await.as_ref() != Some(&method) {
            anyhow::bail!("Relay endpoint changed; start the connection again");
        }
        anyhow::ensure!(
            self.is_device_connected().await,
            "Device routing is not online; cannot create an invitation"
        );
        let qr_url = QrGenerator::build_device_url(&prepared_relay_url, &device_id)?;
        Ok(ConnectionResult {
            method,
            qr_data: Some(QrGenerator::generate_png_base64_from_url(&qr_url)?),
            qr_svg: Some(QrGenerator::generate_svg_from_url(&qr_url)?),
            qr_url: Some(qr_url),
            bot_pairing_code: None,
            bot_link: None,
            pairing_state: PairingState::WaitingForScan,
        })
    }

    pub async fn pairing_state(&self) -> PairingState {
        if self.is_device_connected().await {
            PairingState::Connected
        } else {
            PairingState::Idle
        }
    }

    /// Stop Relay routing and its local host; bots retain their own lifecycle.
    pub async fn stop_relay(&self) {
        let _lifecycle = self.relay_lifecycle.lock().await;
        self.stop_relay_inner().await;
    }

    async fn stop_relay_inner(&self) {
        self.stop_device_connection().await;
        *self.active_method.write().await = None;
        *self.prepared_relay_url.write().await = None;
    }

    /// Legacy `stop()` — stops relay routing.
    pub async fn stop(&self) {
        self.stop_relay().await;
    }

    /// Stop everything.
    pub async fn stop_all(&self) {
        self.stop_relay().await;
    }

    pub async fn is_connected(&self) -> bool {
        self.is_device_connected().await
    }

    pub async fn active_method(&self) -> Option<ConnectionMethod> {
        self.active_method.read().await.clone()
    }

    /// The method this service is serving, when [`requested`] asks for the
    /// endpoint it already serves. A caller that gets one asks for the
    /// invitation with it ([`Self::start`]) instead of preparing the endpoint
    /// again, which would restart a local relay and drop its devices.
    ///
    /// A LAN relay is one endpoint per interface it advertises. A request that
    /// names no interface is served by whichever one is running; a request
    /// that names one is served only when that is the interface in use, also
    /// when it was chosen automatically at start. A request for a different
    /// interface gets `None`.
    pub async fn serving_method(&self, requested: &ConnectionMethod) -> Option<ConnectionMethod> {
        let active = self.active_method.read().await.clone()?;
        if active == *requested {
            return Some(active);
        }
        let (ConnectionMethod::Lan { .. }, ConnectionMethod::Lan { ip: requested_ip }) =
            (&active, requested)
        else {
            return None;
        };
        let Some(requested_ip) = requested_ip else {
            return Some(active);
        };
        let advertised = self.prepared_relay_url.read().await.clone()?;
        let named = lan::build_lan_relay_url_with_ip(self.config.lan_port, requested_ip).ok()?;
        (advertised == named).then_some(active)
    }

    /// Whether a host routing task already owns this endpoint. It may be
    /// reconnecting: preparation can reuse it, but an invitation needs live IO.
    async fn device_routing_serves(&self, url: &str) -> bool {
        if self.account_socket_serves_device().await != Some(true) {
            return false;
        }
        self.device_relay_url
            .read()
            .await
            .as_deref()
            .is_some_and(|connected| {
                openbitfun_product_domains::account::relay_endpoint_base(connected)
                    == openbitfun_product_domains::account::relay_endpoint_base(url)
            })
    }

    // ── P2: Account-authenticated device routing ───────────────────────────

    /// A device is controllable only through an online machine-role socket.
    pub async fn is_device_connected(&self) -> bool {
        self.account_socket_status().await.connected_role() == Some(true)
    }

    /// Whether the account transport is online, including controller-only sockets.
    pub async fn account_socket_connected(&self) -> bool {
        self.account_socket_status()
            .await
            .connected_role()
            .is_some()
    }

    /// Role of the owned routing task, including while it is reconnecting.
    /// Use this for lifecycle/reuse decisions, not to report connectivity.
    pub async fn account_socket_serves_device(&self) -> Option<bool> {
        self.account_socket_status().await.owned_role()
    }

    async fn account_socket_status(&self) -> AccountSocketStatus {
        let client = self.device_relay_client.read().await;
        match client.as_ref() {
            Some(client) => AccountSocketStatus::from_state(
                client.connection_state().await,
                client.serves_device(),
            ),
            None => AccountSocketStatus::Offline,
        }
    }

    pub async fn device_relay_url(&self) -> Option<String> {
        self.device_relay_url.read().await.clone()
    }

    /// Start account device routing. Returns
    /// `(event_rx, authenticated_device_id, connection_id)`.
    ///
    /// `AuthOk` is consumed here (not forwarded) so callers must use the returned
    /// `authenticated_device_id` — and this method adopts it into the persisted
    /// local `DeviceIdentity` before returning.
    ///
    /// `notifier` delivers host stream hints to subscribed controllers; the host
    /// adapter owns pairwise encryption and the routing lease, so it supplies it.
    /// A host priority registers a machine socket and arbitrates local hosts.
    /// With no priority, the endpoint only receives controller events.
    pub async fn start_device_connection(
        &self,
        relay_url: &str,
        session: &AccountSession,
        device_name: &str,
        host_priority: Option<relay_client::DeviceRoutingPriority>,
        notifier: Arc<dyn host_stream::HostStreamNotifier>,
    ) -> Result<(
        tokio::sync::mpsc::Receiver<relay_client::RelayEvent>,
        String,
        u64,
    )> {
        let _lifecycle = self.device_relay_lifecycle.lock().await;
        // Disconnect previous device connection if any.
        self.stop_device_connection_inner().await;

        let (client, mut event_rx) = match host_priority {
            Some(priority) => RelayClient::new_device_host(priority),
            None => RelayClient::new_controller(),
        };
        let client = client.with_account_session(session);
        client.connect(relay_url).await?;
        if let Err(error) = client
            .connect_authenticated(&session.token, device_name)
            .await
        {
            client.disconnect().await;
            return Err(error);
        }

        // Wait for AuthOk (or AuthError) before proceeding so that the
        // device is registered as online on the relay before the caller
        // gets back control.  This prevents an immediate device-list
        // query from seeing the local device as offline.
        //
        // The relay client may emit other events first (e.g. `Connected`),
        // so we loop until we see AuthOk/AuthError or time out.
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
        let auth = loop {
            match tokio::time::timeout_at(deadline, event_rx.recv()).await {
                Ok(Some(relay_client::RelayEvent::AuthOk { user_id, device_id })) => {
                    log::info!("Device connection auth ok: user={user_id} device={device_id}");
                    // AuthOk is consumed here and never forwarded. Adopt immediately
                    // so getDeviceInfo / 本机 marking match the token-bound device.
                    if let Err(e) = DeviceIdentity::adopt_account_device_id(&device_id) {
                        log::warn!("Failed to adopt AuthOk device_id: {e}");
                    }
                    if host_priority.is_some() {
                        let hub = start_host_stream_hub(notifier.clone());
                        if let Some(previous) = self.host_stream_hub.write().await.replace(hub) {
                            previous.close();
                        }
                    }
                    break Ok(device_id);
                }
                Ok(Some(relay_client::RelayEvent::AuthError { message })) => {
                    break Err(anyhow::Error::new(
                        relay_client::PermanentAuthRejection::CREDENTIAL_REJECTED,
                    )
                    .context(message));
                }
                Ok(Some(other)) => {
                    // Non-auth event (e.g. Connected) — skip and keep waiting.
                    log::debug!(
                        "Skipping non-auth relay event while waiting for AuthOk: {other:?}"
                    );
                }
                Ok(None) => {
                    break Err(anyhow::anyhow!(
                        "relay connection closed before auth response"
                    ));
                }
                Err(_) => {
                    break Err(anyhow::anyhow!("timeout waiting for relay auth response"));
                }
            }
        };
        let authenticated_device_id = match auth {
            Ok(id) => id,
            Err(error) => {
                client.disconnect().await;
                return Err(error);
            }
        };

        let online_arc = self.online_devices.clone();
        let device_client_arc = self.device_relay_client.clone();
        let device_lifecycle = self.device_relay_lifecycle.clone();
        let active_connection_id = self.active_device_connection_id.clone();
        let connection_id = self
            .device_connection_generation
            .fetch_add(1, Ordering::AcqRel)
            + 1;
        *device_client_arc.write().await = Some(Arc::new(client));
        *active_connection_id.write().await = Some(connection_id);
        *self.authenticated_device_id.write().await = Some(authenticated_device_id.clone());
        *self.device_relay_url.write().await = Some(relay_url.to_string());
        let authenticated_id = self.authenticated_device_id.clone();
        // Spawn event forwarder that updates presence state; the raw event stream
        // is also forwarded to a new channel for the caller to consume.
        let (forward_tx, forward_rx) = tokio::sync::mpsc::channel(128);
        tokio::spawn(async move {
            while let Some(event) = event_rx.recv().await {
                let should_forward = {
                    let _effect = device_lifecycle.lock().await;
                    if *active_connection_id.read().await != Some(connection_id) {
                        false
                    } else {
                        match &event {
                            relay_client::RelayEvent::DevicePresence { devices } => {
                                *online_arc.write().await = devices.clone();
                            }
                            relay_client::RelayEvent::Disconnected => {
                                *online_arc.write().await = Vec::new();
                            }
                            _ => {}
                        }
                        true
                    }
                };
                if !should_forward {
                    break;
                }
                if forward_tx.send(event).await.is_err() {
                    log::info!("Device routing event consumer closed");
                    break;
                }
            }
            let _effect = device_lifecycle.lock().await;
            let mut active = active_connection_id.write().await;
            if *active == Some(connection_id) {
                *active = None;
                drop(active);
                *device_client_arc.write().await = None;
                *authenticated_id.write().await = None;
                online_arc.write().await.clear();
            }
        });

        Ok((forward_rx, authenticated_device_id, connection_id))
    }

    /// Disconnect the account-authenticated device-routing connection.
    pub async fn stop_device_connection(&self) {
        let _lifecycle = self.device_relay_lifecycle.lock().await;
        self.stop_device_connection_inner().await;
    }

    /// Host streams served to controllers while device routing is alive.
    pub async fn host_stream_hub(&self) -> Option<Arc<host_stream::HostStreamHub>> {
        self.host_stream_hub.read().await.clone()
    }

    async fn stop_device_connection_inner(&self) {
        if let Some(hub) = self.host_stream_hub.write().await.take() {
            hub.close();
        }
        *self.authenticated_device_id.write().await = None;
        *self.device_relay_url.write().await = None;
        *self.active_device_connection_id.write().await = None;
        let client = self.device_relay_client.write().await.take();
        if let Some(client) = client {
            client.disconnect().await;
        }
        self.online_devices.write().await.clear();
    }

    /// Send an encrypted device-to-device message via the account relay.
    pub async fn send_device_message(
        &self,
        target_device_id: &str,
        correlation_id: &str,
        encrypted_data: &str,
        nonce: &str,
    ) -> Result<()> {
        let client = self
            .device_relay_client
            .read()
            .await
            .clone()
            .ok_or_else(|| anyhow::anyhow!("device routing not connected"))?;
        client
            .send_device_message(target_device_id, correlation_id, encrypted_data, nonce)
            .await
    }

    /// Send through the exact device-routing client captured by the caller.
    /// Capture the transport under the lifecycle lease, then release that
    /// lease before awaiting IO. Replacement disconnects the captured epoch;
    /// a slow acknowledgement must not block logout or presence delivery.
    pub async fn send_device_message_if_connection(
        &self,
        expected_connection_id: u64,
        target_device_id: &str,
        correlation_id: &str,
        encrypted_data: &str,
        nonce: &str,
    ) -> Result<bool> {
        self.send_device_message_if_connection_guarded(
            expected_connection_id,
            target_device_id,
            correlation_id,
            encrypted_data,
            nonce,
            || Ok(()),
        )
        .await
    }

    pub async fn send_device_message_if_connection_guarded(
        &self,
        expected_connection_id: u64,
        target_device_id: &str,
        correlation_id: &str,
        encrypted_data: &str,
        nonce: &str,
        before_send: impl Fn() -> Result<()>,
    ) -> Result<bool> {
        let _lifecycle = self.device_relay_lifecycle.lock().await;
        if *self.active_device_connection_id.read().await != Some(expected_connection_id) {
            return Ok(false);
        }
        let client = self
            .device_relay_client
            .read()
            .await
            .clone()
            .ok_or_else(|| anyhow::anyhow!("device routing not connected"))?;
        drop(_lifecycle);
        client
            .send_device_message_guarded(
                target_device_id,
                correlation_id,
                encrypted_data,
                nonce,
                before_send,
            )
            .await?;
        Ok(true)
    }

    /// Current online devices in the account (presence list).
    pub async fn online_devices(&self) -> Vec<relay_client::DevicePresenceEntry> {
        self.online_devices.read().await.clone()
    }
}

#[cfg(test)]
mod host_stream_command_tests;

/// Create the account-scoped host stream owner and bridge runtime invalidation
/// sources into it. Streams hold no offline history: they are materialized by a
/// controller's first read and dropped once nobody reads them.
pub fn start_host_stream_hub(
    notifier: Arc<dyn host_stream::HostStreamNotifier>,
) -> Arc<host_stream::HostStreamHub> {
    let hub = host_stream::HostStreamHub::start(notifier);
    start_session_interaction_publication(&hub);
    hub
}

/// Answer the host-stream commands of one controller. `None` means the command
/// is not a host stream command and belongs to the regular dispatcher.
pub async fn handle_host_stream_command(
    hub: Option<&Arc<host_stream::HostStreamHub>>,
    source_device_id: &str,
    command: &remote_server::RemoteCommand,
) -> Option<remote_server::RemoteResponse> {
    #[cfg(feature = "agent-runtime")]
    let source = if crate::agentic::coordination::get_global_coordinator().is_some() {
        SessionHistorySource::CoreRuntime
    } else {
        // A forward-only read may not invoke the history loader. Do not
        // acknowledge it as complete before the runtime actually has an owner.
        SessionHistorySource::Unavailable
    };
    #[cfg(not(feature = "agent-runtime"))]
    let source = SessionHistorySource::Unavailable;
    handle_host_stream_command_with_source(hub, source_device_id, command, source).await
}

/// Compiling a provider is not evidence it owns the current host's sessions.
#[derive(Clone, Copy)]
pub enum SessionHistorySource {
    Unavailable,
    #[cfg(feature = "agent-runtime")]
    CoreRuntime,
}

pub async fn handle_host_stream_command_with_source(
    hub: Option<&Arc<host_stream::HostStreamHub>>,
    source_device_id: &str,
    command: &remote_server::RemoteCommand,
    source: SessionHistorySource,
) -> Option<remote_server::RemoteResponse> {
    use remote_server::{RemoteCommand, RemoteResponse};
    match command {
        RemoteCommand::GetSessionKey { .. } => Some(RemoteResponse::Error {
            message: host_stream::RELAY_SESSION_HISTORY_RETIRED_MESSAGE.to_string(),
        }),
        RemoteCommand::ReadStream { request } => {
            let Some(hub) = hub else {
                return Some(RemoteResponse::Error {
                    message: "Host streams are unavailable while device routing is offline"
                        .to_string(),
                });
            };
            let page = if is_session_stream(&request.stream_id) {
                match source {
                    SessionHistorySource::Unavailable => return Some(RemoteResponse::Error {
                        message: SESSION_HISTORY_UNAVAILABLE.into(),
                    }),
                    #[cfg(feature = "agent-runtime")]
                    SessionHistorySource::CoreRuntime => hub.read_history(source_device_id, request, |before| {
                        crate::service_agent_runtime::CoreServiceAgentRuntime::load_relay_history_batch(
                            &request.stream_id,
                            before,
                        )
                    }).await,
                }
            } else {
                hub.read(source_device_id, request)
            };
            Some(match page {
                Ok(page) => RemoteResponse::StreamPage {
                    page,
                    subscription_id: request.subscription_id.clone(),
                },
                Err(error) => RemoteResponse::Error {
                    message: error.to_string(),
                },
            })
        }
        RemoteCommand::UnsubscribeStream {
            stream_id,
            subscription_id,
        } => {
            if let Some(hub) = hub {
                hub.unsubscribe_scoped(source_device_id, stream_id, subscription_id.as_deref());
            }
            Some(RemoteResponse::StreamUnsubscribed {
                stream_id: stream_id.clone(),
            })
        }
        _ => None,
    }
}

/// Session streams are keyed by session id; catalog and terminal streams carry
/// their own prefixes and are fed by appends rather than record synchronization.
pub fn is_session_stream(stream_id: &str) -> bool {
    stream_id != host_stream::HOST_CATALOG_ID && !stream_id.starts_with("terminal-")
}

const SESSION_HISTORY_UNAVAILABLE: &str = "Session history is unavailable on this host";

/// Publish the owning runtime's stable persisted session records.
pub async fn synchronize_session_records(
    hub: &host_stream::HostStreamHub,
    session_id: &str,
) -> Result<(), String> {
    #[cfg(feature = "agent-runtime")]
    {
        crate::service_agent_runtime::CoreServiceAgentRuntime::synchronize_relay_session(
            hub, session_id, None,
        )
        .await
    }
    #[cfg(not(feature = "agent-runtime"))]
    {
        let _ = (hub, session_id);
        Err(SESSION_HISTORY_UNAVAILABLE.into())
    }
}

/// Publish only a dirty turn at a semantic message boundary.
pub async fn synchronize_session_record_turn(
    hub: &host_stream::HostStreamHub,
    session_id: &str,
    turn_id: &str,
) -> Result<(), String> {
    #[cfg(feature = "agent-runtime")]
    {
        crate::service_agent_runtime::CoreServiceAgentRuntime::synchronize_relay_session(
            hub,
            session_id,
            Some(turn_id),
        )
        .await
    }
    #[cfg(not(feature = "agent-runtime"))]
    {
        let _ = (hub, session_id, turn_id);
        Err(SESSION_HISTORY_UNAVAILABLE.into())
    }
}

/// Bridge the runtime-owned question mailbox to the host streams. Only revisions
/// travel here; controllers read the authoritative live mailbox on invalidation.
pub fn start_session_interaction_publication(hub: &Arc<host_stream::HostStreamHub>) {
    permission_publication::start(hub);
    #[cfg(feature = "workspace-runtime")]
    start_host_catalog_publication(hub);
    let mut closed = hub.subscribe_closed();
    let weak = Arc::downgrade(hub);
    let manager = crate::service::host_bridges::user_input_manager::get_user_input_manager();
    let mut changes = manager.subscribe_changes();
    tokio::spawn(async move {
        let mut previous = std::collections::HashSet::<String>::new();
        loop {
            if *closed.borrow() {
                break;
            }
            let revision = *changes.borrow_and_update();
            let current: std::collections::HashSet<_> =
                manager.pending_question_counts().into_keys().collect();
            let sessions: std::collections::HashSet<_> =
                previous.union(&current).cloned().collect();
            let Some(hub) = weak.upgrade() else {
                break;
            };
            let events = sessions.into_iter().map(|session_id| {
                (session_id.clone(), "session-interaction-changed".to_string(), serde_json::json!({"sessionId":session_id,"userQuestionsRevision":revision}))
            }).collect::<Vec<_>>();
            if !events.is_empty() {
                tokio::select! {
                    biased;
                    _ = closed.changed() => break,
                    result = hub.append_batch(events) => if let Err(error) = result {
                        log::error!("Unable to publish session interaction invalidation: {error}");
                    }
                }
            }
            drop(hub);
            previous = current;
            tokio::select! {
                biased;
                _ = closed.changed() => break,
                result = changes.changed() => if result.is_err() { break; }
            }
        }
    });
}

#[cfg(feature = "workspace-runtime")]
fn start_host_catalog_publication(hub: &Arc<host_stream::HostStreamHub>) {
    let mut closed = hub.subscribe_closed();
    let weak = Arc::downgrade(hub);
    let mut sessions = crate::service::session::SessionMetadataStore::subscribe_catalog_changes();
    let mut workspaces = crate::service::workspace::WorkspaceService::subscribe_catalog_changes();
    tokio::spawn(async move {
        loop {
            if *closed.borrow() {
                break;
            }
            // Coalesce metadata writes from one runtime operation; no periodic
            // reads or broadcasts occur while the catalog is unchanged.
            tokio::select! {
                biased;
                _ = closed.changed() => break,
                _ = tokio::time::sleep(std::time::Duration::from_millis(75)) => {}
            }
            let sessions_revision = *sessions.borrow_and_update();
            let workspaces_revision = *workspaces.borrow_and_update();
            let Some(hub) = weak.upgrade() else {
                break;
            };
            tokio::select! {
                biased;
                _ = closed.changed() => break,
                result = hub.append(host_stream::HOST_CATALOG_ID.into(), "host-catalog-changed".into(), serde_json::json!({"sessionsRevision":sessions_revision,"workspacesRevision":workspaces_revision})) => {
                    if let Err(error) = result { log::error!("Unable to publish host catalog invalidation: {error}"); }
                }
            }
            drop(hub);
            tokio::select! {
                biased;
                _ = closed.changed() => break,
                result = sessions.changed() => if result.is_err() { break; },
                result = workspaces.changed() => if result.is_err() { break; }
            }
        }
    });
}

/// Live session-list state is runtime-owned but not always a metadata write.
/// Only semantic lifecycle facts invalidate the catalog; output chunks do not.
pub fn notify_session_catalog_event(event: &openbitfun_events::AgenticEvent) {
    use openbitfun_events::AgenticEvent;
    if matches!(
        event,
        AgenticEvent::SessionCreated { .. }
            | AgenticEvent::SessionDeleted { .. }
            | AgenticEvent::SessionTitleGenerated { .. }
            | AgenticEvent::SessionStateChanged { .. }
            | AgenticEvent::DialogTurnStarted { .. }
            | AgenticEvent::DialogTurnCompleted { .. }
            | AgenticEvent::DialogTurnFailed { .. }
            | AgenticEvent::DialogTurnCancelled { .. }
    ) {
        crate::service::session::SessionMetadataStore::notify_catalog_changed();
    }
}

/// Zero-`agent-runtime` host model catalog builder used by `openbitfun_core::{get_ai_model_catalog, get_remote_model_catalog}`.
pub(crate) async fn load_host_model_catalog(
    include_host_catalogs: bool,
) -> Result<remote_server::RemoteModelCatalog, String> {
    use crate::infrastructure::ai::provider_catalog::{
        builtin_provider_catalog_identity, resolve_builtin_provider_catalog,
    };
    use crate::infrastructure::ai::reasoning_catalog::{
        load_models_dev_reasoning_catalog, project_model_reasoning_catalog,
    };
    use crate::service::config::types::{
        AIConfig, DefaultModelsConfig, GlobalConfig, ModelCapability,
    };
    use openbitfun_services_integrations::models_dev::ModelsDevSnapshotSource;
    use openbitfun_services_integrations::remote_connect::{
        build_remote_model_catalog, RemoteDefaultModelsConfig, RemoteModelCapabilityFact,
        RemoteModelCatalogFacts, RemoteModelFacts,
    };

    let config_service = crate::service::config::get_global_config_service()
        .await
        .map_err(|e| format!("Config service not available: {e}"))?;
    let global_config: GlobalConfig = config_service
        .get_config(None)
        .await
        .map_err(|e| format!("Failed to load global config: {e}"))?;
    let ai_config: AIConfig = global_config.ai;
    let models_dev = load_models_dev_reasoning_catalog().await;

    let provider_source = match models_dev.source {
        ModelsDevSnapshotSource::Cache => openbitfun_core_types::ProviderCatalogSource::Cache,
        ModelsDevSnapshotSource::Bundled => openbitfun_core_types::ProviderCatalogSource::Bundle,
        ModelsDevSnapshotSource::Empty => openbitfun_core_types::ProviderCatalogSource::OpenBitFun,
    };
    let reasoning_source = match models_dev.source {
        ModelsDevSnapshotSource::Cache => openbitfun_core_types::ModelsDevCatalogSource::Cache,
        ModelsDevSnapshotSource::Bundled => openbitfun_core_types::ModelsDevCatalogSource::Bundle,
        ModelsDevSnapshotSource::Empty => openbitfun_core_types::ModelsDevCatalogSource::Empty,
    };
    let provider_catalog = if include_host_catalogs {
        resolve_builtin_provider_catalog(
            models_dev.catalog.as_deref(),
            models_dev.sha256.clone(),
            provider_source,
        )
    } else {
        builtin_provider_catalog_identity(
            models_dev.catalog.as_deref(),
            models_dev.sha256.clone(),
            provider_source,
        )
    };
    let models_dev_reasoning_catalog = if include_host_catalogs {
        models_dev.catalog.as_deref().map(|catalog| {
            catalog.reasoning_binding_catalog(models_dev.sha256.clone(), reasoning_source)
        })
    } else {
        None
    };

    let models: Vec<RemoteModelFacts> = ai_config
        .models
        .into_iter()
        .map(|model| {
            let reasoning = project_model_reasoning_catalog(&model, models_dev.catalog.as_deref());
            RemoteModelFacts {
                id: model.id,
                name: model.name,
                provider: model.provider,
                base_url: model.base_url,
                model_name: model.model_name,
                context_window: model.context_window,
                enabled: model.enabled,
                capabilities: model
                    .capabilities
                    .into_iter()
                    .map(|cap| match cap {
                        ModelCapability::TextChat => RemoteModelCapabilityFact::TextChat,
                        ModelCapability::ImageUnderstanding => {
                            RemoteModelCapabilityFact::ImageUnderstanding
                        }
                        ModelCapability::ImageGeneration => {
                            RemoteModelCapabilityFact::ImageGeneration
                        }
                        ModelCapability::Embedding => RemoteModelCapabilityFact::Embedding,
                        ModelCapability::Search => RemoteModelCapabilityFact::Search,
                        ModelCapability::CodeSpecialized => {
                            RemoteModelCapabilityFact::CodeSpecialized
                        }
                        ModelCapability::FunctionCalling => {
                            RemoteModelCapabilityFact::FunctionCalling
                        }
                        ModelCapability::SpeechRecognition => {
                            RemoteModelCapabilityFact::SpeechRecognition
                        }
                    })
                    .collect(),
                reasoning: Some(reasoning),
            }
        })
        .collect();

    let defaults: &DefaultModelsConfig = &ai_config.default_models;
    let default_models = RemoteDefaultModelsConfig {
        primary: defaults.primary.clone(),
        fast: defaults.fast.clone(),
        search: defaults.search.clone(),
        image_understanding: defaults.image_understanding.clone(),
        image_generation: defaults.image_generation.clone(),
        speech_recognition: defaults.speech_recognition.clone(),
    };

    Ok(build_remote_model_catalog(RemoteModelCatalogFacts {
        last_modified_ms: global_config.last_modified.timestamp_millis(),
        source_version: Some(models_dev.version),
        models,
        provider_catalog,
        models_dev_reasoning_catalog,
        default_models,
        session_model_id: None,
        session_reasoning_preset: None,
    }))
}

/// Zero-`agent-runtime` projection of this machine's models.dev catalogs.
pub(crate) async fn load_local_models_dev_catalogs() -> Result<crate::LocalModelsDevCatalogs, String>
{
    use crate::infrastructure::ai::provider_catalog::resolve_builtin_provider_catalog;
    use crate::infrastructure::ai::reasoning_catalog::load_models_dev_reasoning_catalog;
    use openbitfun_services_integrations::models_dev::ModelsDevSnapshotSource;

    let models_dev = load_models_dev_reasoning_catalog().await;
    let provider_source = match models_dev.source {
        ModelsDevSnapshotSource::Cache => openbitfun_core_types::ProviderCatalogSource::Cache,
        ModelsDevSnapshotSource::Bundled => openbitfun_core_types::ProviderCatalogSource::Bundle,
        ModelsDevSnapshotSource::Empty => openbitfun_core_types::ProviderCatalogSource::OpenBitFun,
    };
    let reasoning_source = match models_dev.source {
        ModelsDevSnapshotSource::Cache => openbitfun_core_types::ModelsDevCatalogSource::Cache,
        ModelsDevSnapshotSource::Bundled => openbitfun_core_types::ModelsDevCatalogSource::Bundle,
        ModelsDevSnapshotSource::Empty => openbitfun_core_types::ModelsDevCatalogSource::Empty,
    };
    Ok(crate::LocalModelsDevCatalogs {
        provider_catalog: resolve_builtin_provider_catalog(
            models_dev.catalog.as_deref(),
            models_dev.sha256.clone(),
            provider_source,
        ),
        models_dev_reasoning_catalog: models_dev.catalog.as_deref().map(|catalog| {
            catalog.reasoning_binding_catalog(models_dev.sha256.clone(), reasoning_source)
        }),
    })
}

/// Resolve a file target for a workspace/session without requiring `agent-runtime`.
pub(crate) async fn resolve_scoped_file_target_with_identity(
    path: &str,
    session_id: Option<&str>,
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
    remote_connection_id: Option<&str>,
) -> Result<
    (
        openbitfun_services_integrations::remote_connect::file_projection::SessionFileTarget,
        String,
    ),
    String,
> {
    #[cfg(feature = "agent-runtime")]
    {
        crate::service_agent_runtime::CoreServiceAgentRuntime::scoped_remote_file_target_with_identity(
            path,
            session_id,
            workspace_id,
            workspace_path,
            remote_connection_id,
        )
        .await
    }
    #[cfg(not(feature = "agent-runtime"))]
    {
        use crate::service::workspace_binding::WorkspaceBinding;
        if session_id.is_some() {
            // Without a session owner we cannot verify its workspace, even if
            // the caller also supplied an otherwise valid workspace record.
            return Err("Session-bound file access is unavailable on this host".into());
        }
        let connection = remote_connection_id.filter(|id| !id.is_empty());
        let id = workspace_id.map(str::trim).filter(|id| !id.is_empty());
        let record_id = if let Some(id) = id {
            id.to_owned()
        } else {
            let path = workspace_path
                .filter(|path| !path.trim().is_empty())
                .ok_or("File workspace identity is required when no session is supplied")?;
            let service = crate::service::workspace::get_global_workspace_service()
                .ok_or("Workspace service is unavailable")?;
            service
                .resolve_legacy_workspace_reference(None, path, connection, None)
                .await
                .map_err(|error| error.to_string())?
                .ok_or("Explicit file workspace cannot be resolved")?
                .id
        };
        let binding = WorkspaceBinding::resolve(&record_id)
            .await
            .map_err(|error| format!("File workspace {record_id} cannot be resolved: {error}"))?;
        // The record is authoritative. A legacy path must match its provider
        // too; it is never sufficient authority to construct a local binding.
        if (id.is_none() || connection.is_some()) && binding.connection_id() != connection {
            return Err(
                "Explicit file workspace provider does not match its connection identity".into(),
            );
        }
        let target_id = match binding.connection_id() {
            // The upload scope reserves this value for host-local IO.
            Some("local") => return Err("Invalid remote file workspace connection identity".into()),
            Some(connection) => connection.to_owned(),
            None => "local".to_owned(),
        };
        let target = resolve_file_target_for_binding(path, None, binding).await?;
        Ok((target, target_id))
    }
}

/// Resolve a `SessionFileTarget` from a `WorkspaceBinding` without requiring `agent-runtime`.
pub(crate) async fn resolve_file_target_for_binding(
    path: &str,
    session_id: Option<&str>,
    binding: crate::service::workspace_binding::WorkspaceBinding,
) -> Result<
    openbitfun_services_integrations::remote_connect::file_projection::SessionFileTarget,
    String,
> {
    #[cfg(feature = "agent-runtime")]
    {
        crate::service_agent_runtime::CoreServiceAgentRuntime::file_target_for_binding(
            path, session_id, binding,
        )
        .await
    }
    #[cfg(not(feature = "agent-runtime"))]
    {
        use openbitfun_runtime_ports::WorkspaceFileSystem;
        use openbitfun_services_integrations::remote_connect::file_projection::{
            normalize_file_reference, SessionFileTarget,
        };
        let _ = session_id;
        let normalized = normalize_file_reference(path)?;
        if normalized.trim().starts_with("openbitfun://") {
            return Err("Runtime artifact file access is unavailable on this host".into());
        }
        let root_path = binding.root_path_string();
        let remote = binding.is_remote();
        let fs: Arc<dyn WorkspaceFileSystem> = match binding.connection_id() {
            None => Arc::new(openbitfun_services_core::workspace::LocalWorkspaceFs),
            #[cfg(not(feature = "ssh-remote"))]
            Some(id) => {
                return Err(format!(
                    "SSH file workspace {id} is unavailable on this host"
                ))
            }
            #[cfg(feature = "ssh-remote")]
            Some(id) => {
                use crate::service::remote_ssh::workspace_state::ensure_saved_connection_services;
                use openbitfun_services_integrations::remote_ssh::RemoteWorkspaceFs;
                let state = ensure_saved_connection_services().await?;
                let ssh = state
                    .get_ssh_manager()
                    .await
                    .ok_or("SSH connection manager is unavailable")?;
                ssh.ensure_connected(id)
                    .await
                    .map_err(|e| format!("SSH file workspace {id} is unavailable: {e}"))?;
                let files = state
                    .get_file_service()
                    .await
                    .ok_or("SSH file service is unavailable")?;
                Arc::new(RemoteWorkspaceFs::new(id.to_owned(), files))
            }
        };
        // Remote absolute paths are POSIX even on a Windows controller.
        let resolved_path = if remote && normalized.starts_with('/') {
            normalized
        } else {
            fs.join_path(&root_path, &[&normalized])
        };
        Ok(SessionFileTarget {
            fs,
            path: resolved_path,
            root: root_path,
            remote,
        })
    }
}

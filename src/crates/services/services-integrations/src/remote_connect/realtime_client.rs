//! Shared Happy-style Socket.IO RPC adapter for product hosts and controllers.
//! IO, acknowledgement ownership and admission stay below platform adapters.
use anyhow::{anyhow, bail, Result};
use futures::{future::BoxFuture, stream::FuturesUnordered, FutureExt, StreamExt};
use log::debug;
use serde_json::{json, Value};
use sioc::error::AckError;
use sioc::prelude::*;
use std::time::Duration;

/// Default end-to-end device RPC deadline, unchanged for ordinary commands.
pub const DEFAULT_RPC_TIMEOUT: Duration = Duration::from_secs(120);

/// Deadlines for one relay RPC: the target's reply deadline (sent as
/// `timeoutMs`), the Socket.IO acknowledgement wait, and the overall guard.
/// The acknowledgement and guard keep the previous 3 s / 5 s margins over the
/// target deadline so the target's own timeout error arrives first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct RpcCallDeadlines {
    pub target: Duration,
    pub ack: Duration,
    pub overall: Duration,
}

impl RpcCallDeadlines {
    pub(crate) fn for_timeout(timeout: Duration) -> Self {
        let target = timeout.max(Duration::from_secs(1));
        Self {
            target,
            ack: target + Duration::from_secs(3),
            overall: target + Duration::from_secs(5),
        }
    }
}

/// Stable text for an acknowledgement the socket lost because its connection
/// closed (a reconnect, a device switch, a revoked socket) before the Relay
/// answered. The frontend matches this prefix; keep it byte-stable.
pub const RELAY_REPLY_LOST: &str =
    "Relay connection closed before the reply arrived; delivery outcome is unknown";

/// The Relay always answers an acknowledged event, so a dropped acknowledgement
/// means this socket went away. Say so instead of the transport's own text.
fn ack_error(error: AckError) -> anyhow::Error {
    match error {
        AckError::Recv(_) => anyhow!(RELAY_REPLY_LOST),
        other => anyhow::Error::from(other),
    }
}

/// An explicit rejection of these credentials/this identity, not a generic
/// transport failure. The original Socket.IO ConnectError stays in the chain.
#[derive(Debug, Clone, Copy, thiserror::Error)]
#[error("Relay authentication rejected: {0}; sign in again")]
pub struct PermanentAuthRejection(&'static str);

impl PermanentAuthRejection {
    /// Used by host adapters that received the terminal AuthError event.
    pub const CREDENTIAL_REJECTED: Self = Self("device credential rejected");
}

pub fn is_permanent_auth_rejection(error: &anyhow::Error) -> bool {
    error.is::<PermanentAuthRejection>()
}

fn connect_error(error: ConnectError) -> anyhow::Error {
    // A namespace rejection is not necessarily permanent (capacity, identity
    // backend unavailable, etc.). Prefer protocol fields over legacy wording.
    let field = |key: &str| {
        error
            .extra
            .get("data")
            .and_then(|data| data.get(key))
            .or_else(|| error.extra.get(key))
    };
    let status = field("status")
        .or_else(|| field("statusCode"))
        .and_then(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok()));
    let code = field("code")
        .and_then(Value::as_str)
        .unwrap_or(&error.message)
        .trim();
    let reason = match status {
        Some(401) => Some("unauthorized (HTTP 401)"),
        Some(403) => Some("forbidden (HTTP 403)"),
        Some(_) => None,
        None if [
            "unauthorized",
            "invalid_token",
            "token_expired",
            "token_revoked",
            "invalid or expired token",
            "invalid token",
            "expired token",
            "revoked token",
        ]
        .iter()
        .any(|s| code.eq_ignore_ascii_case(s)) =>
        {
            Some("invalid or expired token")
        }
        None if code.eq_ignore_ascii_case("forbidden") => Some("forbidden"),
        None if code.eq_ignore_ascii_case("machine identity mismatch") => {
            Some("machine identity mismatch")
        }
        None => None,
    };
    let error = anyhow::Error::new(error);
    match reason {
        Some(reason) => error.context(PermanentAuthRejection(reason)),
        None => error.context("Relay authentication rejected"),
    }
}

pub(crate) fn rpc_call_payload(target: &str, params: Value, timeout: Duration) -> Value {
    let timeout_ms = u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX);
    json!({"method":format!("{target}:invoke"),"params":params,"timeoutMs":timeout_ms})
}

/// Authentication payload shared by all Rust hosts and controllers.
///
/// Every (re)connect carries the build string and control-contract protocol
/// number so the Relay can gate compatibility instead of treating this device
/// as legacy.
pub fn account_auth_payload(token: &str, machine: bool) -> Value {
    json!({
        "token": token,
        "clientType": if machine { "machine-scoped" } else { "user-scoped" },
        "clientVersion": openbitfun_product_domains::account::client_version(),
        "clientProtocol": openbitfun_product_domains::account::CLIENT_PROTOCOL_VERSION,
    })
}

#[derive(Debug, AckType, SerializePayload, DeserializePayload)]
pub struct JsonAck(pub Value);

macro_rules! json_event {
    ($name:ident, $wire:literal, $ack:ty) => {
        #[derive(Debug, SerializePayload, DeserializePayload)]
        pub struct $name(pub Value);
        impl EventType for $name {
            const NAME: &'static str = $wire;
            type Ack = $ack;
            type Binary = NoBinary;
        }
    };
}
json_event!(RpcCall, "rpc-call", HasAck<JsonAck>);
json_event!(RpcRegister, "rpc-register", HasAck<JsonAck>);
json_event!(RpcRequest, "rpc-request", HasAck<JsonAck>);
json_event!(AuthOk, "auth-ok", NoAck);
json_event!(Update, "update", NoAck);
json_event!(Ephemeral, "ephemeral", NoAck);
json_event!(MachineEvent, "machine-event", HasAck<JsonAck>);
json_event!(Registered, "rpc-registered", NoAck);

#[derive(Debug, EventRouter)]
pub enum Incoming {
    AuthOk(Event<AuthOk>),
    RpcRequest(Event<RpcRequest>),
    Update(Event<Update>),
    Ephemeral(Event<Ephemeral>),
    Registered(Event<Registered>),
}

// Event-router failures concern one application message (including events
// from newer peers), not the Engine.IO session or its authentication.
fn decode_event(event: DynEvent) -> Option<Incoming> {
    Incoming::try_from(event)
        .map_err(|_| debug!("Ignored unrecognized or malformed relay event"))
        .ok()
}

fn reject_request(sender: &SocketSender, id: AckId<JsonAck>, reason: &str) {
    let ack = JsonAck(json!({"$relayError":format!("{reason}; request was not executed")}));
    // Acknowledge normally, but never park the only namespace reader behind
    // a full manager inbox: the manager may itself be waiting for this reader.
    // Don't create an unbounded secondary queue of rejection writes either.
    if !matches!(sender.acknowledge(id, ack).now_or_never(), Some(Ok(()))) {
        debug!("Could not enqueue relay request rejection");
    }
}

/// One connection epoch. The owner replaces this entire object on reconnect;
/// outstanding calls never migrate to a new socket or retry automatically.
pub struct RealtimeConnection {
    sender: SocketSender,
    receiver: SocketReceiver,
    downloads: FuturesUnordered<BoxFuture<'static, Option<Incoming>>>,
    // Sole lifetime owner; even an aborted handshake/close (or an outstanding
    // RealtimeSender clone) cannot leave the driver's real socket running.
    shutdown: tokio::sync::oneshot::Sender<()>,
    driver: tokio::task::JoinHandle<Result<(), sioc::error::ClientError>>,
    payloads: super::realtime_payload::PayloadClient,
    pub user_id: String,
    pub device_id: String,
}

#[derive(Clone)]
pub struct RealtimeSender {
    sender: SocketSender,
    payloads: super::realtime_payload::PayloadClient,
}

impl RealtimeConnection {
    pub async fn connect(relay_url: &str, token: &str, machine: bool) -> Result<Self> {
        Self::connect_owned(
            relay_url,
            token,
            machine,
            Default::default(),
            None,
            Duration::from_secs(15),
        )
        .await
    }

    pub(super) async fn connect_owned(
        relay_url: &str,
        token: &str,
        machine: bool,
        driver_fence: std::sync::Arc<tokio::sync::Mutex<()>>,
        account_lease: Option<super::relay_client::RpcDriverLease>,
        deadline: Duration,
    ) -> Result<Self> {
        super::relay_client::ensure_rustls_crypto_provider();
        let mut base = super::account::validate_authenticated_relay_url(relay_url)?;
        // url::join treats a final segment as a file unless it ends in '/'.
        // Preserve the official versioned Relay mount as well as local roots.
        base.set_path(&format!("{}/", base.path().trim_end_matches('/')));
        let payloads = super::realtime_payload::PayloadClient::new(&base, token)?;
        let (shutdown, lifetime) = tokio::sync::oneshot::channel();
        let lease = driver_fence.lock_owned().await;
        let client = ClientBuilder::new(base)
            .path("v1/updates/")
            .transport(TransportStrategy::WebSocketUntil(lifetime))
            .channels(64usize)
            .http_client(super::relay_http::relay_http_client().clone())
            .open()?;
        // One task joins the actual driver even if the handshake owner is
        // cancelled. The outer epoch drains its lease during explicit teardown.
        let (opened, socket) = tokio::sync::oneshot::channel();
        let auth = account_auth_payload(token, machine).to_string();
        let driver = tokio::spawn(async move {
            let _epoch = lease;
            let _account = account_lease;
            let _ = opened.send(client.connect_with("/", auth).await);
            client.join().await
        });
        let result = tokio::time::timeout(deadline, async {
            let (sender, receiver) = socket.await??;
            Self::authenticate(sender, receiver, machine).await
        })
        .await
        .unwrap_or_else(|_| Err(anyhow!("Relay authentication timed out")));
        match result {
            Ok((sender, receiver, user_id, device_id)) => Ok(Self {
                sender,
                receiver,
                downloads: FuturesUnordered::new(),
                shutdown,
                driver,
                payloads,
                user_id,
                device_id,
            }),
            Err(error) => {
                drop(shutdown);
                if let Ok(Err(sioc::error::ClientError::Manager(
                    sioc::error::ManagerError::Engine(engine),
                ))) = driver.await
                {
                    match engine.upgrade_status() {
                        Some(401) => {
                            return Err(PermanentAuthRejection("unauthorized (HTTP 401)").into())
                        }
                        Some(403) => {
                            return Err(PermanentAuthRejection("forbidden (HTTP 403)").into())
                        }
                        _ => {}
                    }
                }
                Err(error)
            }
        }
    }

    async fn authenticate(
        sender: SocketSender,
        mut receiver: SocketReceiver,
        machine: bool,
    ) -> Result<(SocketSender, SocketReceiver, String, String)> {
        let identity = loop {
            match receiver
                .recv()
                .await
                .ok_or_else(|| anyhow!("Relay connection closed"))?
            {
                Signal::Event(event) => {
                    if let Some(Incoming::AuthOk(event)) = decode_event(event) {
                        break event.payload.0;
                    }
                }
                Signal::Connect(_) => {}
                Signal::ConnectError(error) => return Err(connect_error(error)),
                Signal::Disconnect => {
                    bail!("Relay disconnected before authentication completed")
                }
            }
        };
        let user_id = identity["userId"]
            .as_str()
            .ok_or_else(|| anyhow!("Missing account identity"))?;
        let device_id = identity["deviceId"]
            .as_str()
            .ok_or_else(|| anyhow!("Missing device identity"))?;
        if machine {
            let ack = sender
                .emit(RpcRegister(json!({"method":format!("{device_id}:invoke")})))
                .await?
                .timeout(Duration::from_secs(10))
                .await
                .map_err(ack_error)?;
            if ack.payload.0["ok"] != true {
                bail!("Relay RPC registration rejected");
            }
        }
        Ok((sender, receiver, user_id.into(), device_id.into()))
    }
    pub fn sender(&self) -> RealtimeSender {
        RealtimeSender {
            sender: self.sender.clone(),
            payloads: self.payloads.clone(),
        }
    }
    pub async fn receive(&mut self) -> Result<Incoming> {
        loop {
            let signal = tokio::select! {
                completed = self.downloads.next(), if !self.downloads.is_empty() => {
                    if let Some(Some(incoming)) = completed { return Ok(incoming); }
                    continue;
                }
                signal = self.receiver.recv() => signal.ok_or_else(|| anyhow!("Relay connection closed"))?,
            };
            match signal {
                Signal::Event(event) => {
                    let Some(incoming) = decode_event(event) else {
                        continue;
                    };
                    let Incoming::RpcRequest(mut request) = incoming else {
                        return Ok(incoming);
                    };
                    let Some(params) = request.payload.0.get_mut("params") else {
                        reject_request(&self.sender, request.id, "RPC params missing");
                        continue;
                    };
                    let download = match self.payloads.prepare_download(params) {
                        Ok(None) => return Ok(Incoming::RpcRequest(request)),
                        Ok(Some(download)) => download,
                        Err(error) => {
                            reject_request(&self.sender, request.id, &error.to_string());
                            continue;
                        }
                    };
                    *params = Value::Null;
                    let payloads = self.payloads.clone();
                    let sender = self.sender.clone();
                    self.downloads.push(Box::pin(async move {
                        match payloads.download(download).await {
                            Ok(value) => {
                                request.payload.0["params"] = value;
                                Some(Incoming::RpcRequest(request))
                            }
                            Err(_) => {
                                reject_request(&sender, request.id, "RPC payload unavailable");
                                None
                            }
                        }
                    }));
                }
                Signal::Connect(_) => {}
                Signal::ConnectError(error) => return Err(connect_error(error)),
                Signal::Disconnect => bail!("Relay disconnected"),
            }
        }
    }
    pub async fn close(self) {
        // A server-initiated close may already have stopped the Socket.IO
        // manager. Do not let graceful teardown block the reconnect owner.
        drop(self.downloads);
        drop(self.shutdown);
        drop(self.sender);
        drop(self.receiver);
        // Joining releases the Engine.IO heartbeat and socket tasks as well as
        // the namespace. A replacement connection has no abandoned owner.
        let _ = self.driver.await;
    }
}
impl RealtimeSender {
    pub async fn event(&self, target: &str, params: Value) -> Result<()> {
        let response = self
            .sender
            .emit(MachineEvent(
                json!({"targetDeviceId":target,"params":params}),
            ))
            .await?
            .timeout(Duration::from_secs(10))
            .await
            .map_err(ack_error)?;
        if response.payload.0["ok"] != true {
            bail!(
                "Relay event rejected: {}",
                response.payload.0["error"]
                    .as_str()
                    .unwrap_or("no reason provided by relay")
            );
        }
        Ok(())
    }
    pub async fn call(&self, target: &str, params: Value) -> Result<Value> {
        self.call_with_timeout(target, params, DEFAULT_RPC_TIMEOUT)
            .await
    }
    /// Call a target device with an explicit end-to-end deadline. The relay
    /// forwards `timeoutMs` to the target, whose reply owner uses it as its
    /// deadline, so a long-running command must carry its budget here.
    pub async fn call_with_timeout(
        &self,
        target: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value> {
        self.call_with_timeout_guarded(target, params, timeout, || Ok(()))
            .await
    }

    pub(super) async fn call_with_timeout_guarded(
        &self,
        target: &str,
        params: Value,
        timeout: Duration,
        before_send: impl Fn() -> Result<()>,
    ) -> Result<Value> {
        before_send()?;
        let params = self.payloads.upload_if_large(params).await?;
        let deadlines = RpcCallDeadlines::for_timeout(timeout);
        let ack = tokio::time::timeout(deadlines.overall, async {
            before_send()?;
            self.sender
                .emit(RpcCall(rpc_call_payload(target, params, deadlines.target)))
                .await?
                .timeout(deadlines.ack)
                .await
                .map_err(ack_error)
        })
        .await
        .map_err(|_| anyhow!("Relay RPC timed out; delivery outcome is unknown"))??;
        let result = ack.payload.0;
        if result["ok"] != true {
            bail!("{}", result["error"].as_str().unwrap_or("Relay RPC failed"));
        }
        self.payloads
            .resolve(
                result
                    .get("result")
                    .cloned()
                    .ok_or_else(|| anyhow!("Relay RPC response missing result"))?,
            )
            .await
    }
    pub async fn respond(&self, id: AckId<JsonAck>, result: Value) -> Result<()> {
        let result = self.payloads.upload_if_large(result).await?;
        tokio::time::timeout(
            Duration::from_secs(10),
            self.sender.acknowledge(id, JsonAck(result)),
        )
        .await
        .map_err(|_| anyhow!("Relay response write timed out"))??;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn prepared_request_is_rejected_when_capabilities_change_during_bulk_upload() {
        use futures::{SinkExt, StreamExt};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio_tungstenite::{accept_async, tungstenite::Message};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let session =
            super::super::account::AccountSession::new("token".into(), "user".into(), [7; 32]);
        let server_session = session.clone();
        let (finished_tx, finished_rx) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            let handshake = json!({"sid":"fixture", "upgrades":[], "pingInterval":25000,
                "pingTimeout":5000, "maxPayload":1000000});
            socket
                .send(Message::Text(format!("0{handshake}").into()))
                .await
                .unwrap();
            assert!(socket
                .next()
                .await
                .unwrap()
                .unwrap()
                .into_text()
                .unwrap()
                .starts_with("40"));
            socket
                .send(Message::Text("40{\"sid\":\"fixture\"}".into()))
                .await
                .unwrap();
            let authenticated = json!(["auth-ok", {"userId":"user", "deviceId":"controller"}]);
            socket
                .send(Message::Text(format!("42{authenticated}").into()))
                .await
                .unwrap();

            let (mut upload, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buffer = [0; 8192];
            let header_end = loop {
                let length = upload.read(&mut buffer).await.unwrap();
                assert!(length > 0);
                request.extend_from_slice(&buffer[..length]);
                if let Some(end) = request.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
                    break end + 4;
                }
            };
            let header = String::from_utf8_lossy(&request[..header_end]);
            assert!(header.starts_with("POST /v1/rpc/payloads "));
            let body_length = header
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().unwrap())
                })
                .unwrap();
            while request.len() < header_end + body_length {
                let length = upload.read(&mut buffer).await.unwrap();
                assert!(length > 0);
                request.extend_from_slice(&buffer[..length]);
            }
            server_session.clear_peer_keys().await;
            let body = json!({"$relayPayload":{"id":uuid::Uuid::new_v4().to_string(),"bytes":body_length}}).to_string();
            upload.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
            tokio::select! {
                _ = finished_rx => {},
                frame = socket.next() => panic!("Retired ciphertext reached the wire: {frame:?}"),
            }
        });
        let connection = RealtimeConnection::connect(&url, "token", false)
            .await
            .unwrap();
        let before_send = session.peer_message_guard();
        let error = connection
            .sender()
            .call_with_timeout_guarded(
                "host",
                json!({"encrypted_data":"x".repeat(140_000)}),
                Duration::from_secs(5),
                || before_send(true),
            )
            .await
            .unwrap_err();
        assert!(error
            .to_string()
            .contains("capabilities changed; request was not submitted"));
        finished_tx.send(()).unwrap();
        server.await.unwrap();
        connection.close().await;
    }

    #[tokio::test]
    async fn a_dropped_acknowledgement_reads_as_a_lost_reply() {
        let (sender, receiver) = tokio::sync::oneshot::channel::<()>();
        drop(sender);
        let dropped = receiver.await.unwrap_err();
        let error = ack_error(AckError::Recv(dropped));
        assert_eq!(error.to_string(), RELAY_REPLY_LOST);
    }

    #[test]
    fn namespace_refusal_preserves_protocol_reason_not_just_human_text() {
        for (wire, permanent) in [
            (
                json!({"message":"denied","data":{"statusCode":"403"}}),
                true,
            ),
            (
                json!({"message":"renew credentials","code":"TOKEN_REVOKED"}),
                true,
            ),
            (json!({"message":"invalid or expired token"}), true),
            (
                json!({"message":"unauthorized","data":{"status":503}}),
                false,
            ),
            (
                json!({"message":"authentication backend unavailable"}),
                false,
            ),
        ] {
            let error = connect_error(serde_json::from_value(wire).unwrap());
            assert_eq!(is_permanent_auth_rejection(&error), permanent);
            assert!(error.downcast_ref::<ConnectError>().is_some());
        }
    }

    #[tokio::test]
    async fn handshake_deadline_drains_the_driver_even_without_a_first_frame() {
        use futures::{SinkExt, StreamExt};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio_tungstenite::{accept_async, tungstenite::Message};

        for upgraded in [false, true] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let peer = tokio::spawn(async move {
                let (mut stream, _) = listener.accept().await.unwrap();
                if upgraded {
                    let mut ws = accept_async(stream).await.unwrap();
                    ws.send(Message::text(r#"0{"sid":"cold","upgrades":[],"pingInterval":60000,"pingTimeout":60000,"maxPayload":1000000}"#)).await.unwrap();
                    assert!(ws
                        .next()
                        .await
                        .unwrap()
                        .unwrap()
                        .into_text()
                        .unwrap()
                        .starts_with("40"));
                    // No auth-ok and no server-side timeout or close.
                    assert!(!matches!(ws.next().await, Some(Ok(Message::Text(_)))));
                } else {
                    let mut buf = [0; 2048];
                    let mut received = Vec::new();
                    while !received.windows(4).any(|p| p == b"\r\n\r\n") {
                        let n = stream.read(&mut buf).await.unwrap();
                        assert!(n > 0);
                        received.extend_from_slice(&buf[..n]);
                    }
                    // Keep the HTTP upgrade pending. The client must drop TCP.
                    match stream.read(&mut buf).await {
                        Ok(n) => assert_eq!(n, 0),
                        Err(e) => assert_eq!(e.kind(), std::io::ErrorKind::ConnectionReset),
                    }
                    let _ = stream.shutdown().await;
                }
            });
            let fence = std::sync::Arc::new(tokio::sync::Mutex::new(()));
            let result = RealtimeConnection::connect_owned(
                &url,
                "fixture",
                false,
                fence.clone(),
                None,
                Duration::from_secs(2),
            )
            .await;
            assert!(result
                .err()
                .expect("stalled handshake must fail")
                .to_string()
                .contains("timed out"));
            assert!(fence.try_lock().is_ok(), "the driver still owns the socket");
            tokio::time::timeout(Duration::from_secs(3), peer)
                .await
                .expect("peer still has a connection")
                .unwrap();
        }
    }

    #[tokio::test]
    async fn upgrade_refusals_preserve_the_actual_http_status() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        for (status, permanent) in [
            ("401 Unauthorized", true),
            ("403 Forbidden", true),
            ("503 Service Unavailable", false),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let peer = tokio::spawn(async move {
                let (mut conn, _) = listener.accept().await.unwrap();
                assert!(conn.read(&mut [0; 4096]).await.unwrap() > 0);
                conn.write_all(
                    format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .as_bytes(),
                )
                .await
                .unwrap();
            });
            let err = RealtimeConnection::connect(&url, "fixture", false)
                .await
                .err()
                .unwrap();
            assert_eq!(
                is_permanent_auth_rejection(&err),
                permanent,
                "{status}: {err:#}"
            );
            peer.await.unwrap();
        }
    }

    #[test]
    fn default_rpc_payload_keeps_the_legacy_deadlines() {
        let deadlines = RpcCallDeadlines::for_timeout(DEFAULT_RPC_TIMEOUT);
        assert_eq!(deadlines.target, Duration::from_secs(120));
        assert_eq!(deadlines.ack, Duration::from_secs(123));
        assert_eq!(deadlines.overall, Duration::from_secs(125));
        let payload = rpc_call_payload("device-1", json!({"nonce":"n"}), deadlines.target);
        assert_eq!(payload["method"], "device-1:invoke");
        assert_eq!(payload["timeoutMs"], 120_000);
    }

    #[test]
    fn long_rpc_carries_its_budget_to_the_target() {
        let deadlines = RpcCallDeadlines::for_timeout(Duration::from_millis(185_000));
        let payload = rpc_call_payload("device-1", json!({}), deadlines.target);
        // Hosts derive their reply deadline from this field.
        assert_eq!(payload["timeoutMs"], 185_000);
        assert!(deadlines.ack > deadlines.target);
        assert!(deadlines.overall > deadlines.ack);
    }
}

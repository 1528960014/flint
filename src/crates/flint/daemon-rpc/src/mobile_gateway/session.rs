//! Shared per-client E2EE handshake, RPC dispatch, and event subscription engine
//! used identically by L1 LAN Direct WS and L2 Relay Tunnel connections.

use std::sync::{Arc, RwLock};

use flint_mobile_protocol::{
    now_unix_secs, random_b64u, verify_timestamp_window, AuthErrorCode, AuthErrorFrame,
    AuthHelloFrame, AuthOkFrame, EphemeralX25519KeyPair, JsonRpcEventNotification, JsonRpcRequest,
    MobileEventKind, PairInitFrame, PairOkFrame, ProtocolFrame, SessionCipher,
};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use crate::mobile_gateway::{
    events::SequencedMobileEvent, facade::dispatch_mobile_rpc, store::PairTokenValidationError,
    MobileGatewayManager,
};
use crate::{DaemonEventBus, DaemonRouter};

/// Active transport kind for a connected mobile client.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClientTransportKind {
    Lan,
    Relay,
}

/// Client chat streaming subscription set via `mobile.session.subscribe`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ClientSubscription {
    pub assistant_id: String,
    pub session_id: Option<String>,
}

/// Outbound command pushed to a live mobile client session task.
#[derive(Debug)]
pub(crate) enum ClientOutbound {
    Frame(ProtocolFrame),
    Disconnect(&'static str),
}

/// Handle kept in `MobileGatewayManager`'s live client table.
#[derive(Clone)]
pub(crate) struct ActiveClientHandle {
    pub conn_id: u64,
    pub transport: ClientTransportKind,
    pub cipher: SessionCipher,
    pub subscription: Arc<RwLock<Option<ClientSubscription>>>,
    pub tx: mpsc::Sender<ClientOutbound>,
}

impl ActiveClientHandle {
    /// Returns true if `ev` should be delivered to this client based on its subscription.
    pub(crate) fn should_receive_event(&self, ev: &SequencedMobileEvent) -> bool {
        if ev.envelope.event != MobileEventKind::ChatDelta {
            return true;
        }
        let guard = self.subscription.read().unwrap_or_else(|p| p.into_inner());
        let Some(sub) = guard.as_ref() else {
            return false;
        };
        if let Some(sub_sid) = sub.session_id.as_deref() {
            return ev.session_id.as_deref() == Some(sub_sid);
        }
        if let Some(ev_aid) = ev.assistant_id.as_deref() {
            return ev_aid == sub.assistant_id;
        }
        true
    }

    /// Encrypt and enqueue a `mobile.event` notification for this client.
    pub(crate) fn try_push_event(&self, ev: &SequencedMobileEvent) {
        if !self.should_receive_event(ev) {
            return;
        }
        let notif = JsonRpcEventNotification::new(ev.envelope.clone());
        if let Ok(env) = self.cipher.seal_json(&notif) {
            let _ = self
                .tx
                .try_send(ClientOutbound::Frame(ProtocolFrame::from(env)));
        }
    }
}

/// Result of processing a pre-encryption handshake frame (`pair_init` or `auth_hello`).
pub(crate) struct HandshakeOutcome {
    pub response_frame: ProtocolFrame,
    pub authenticated: Option<AuthenticatedSession>,
}

pub(crate) struct AuthenticatedSession {
    pub conn_id: u64,
    pub client_id: String,
    pub cipher: SessionCipher,
}

/// Validate a `pair_init` frame, consume the one-time token, persist trust, and derive E2EE cipher.
pub(crate) fn handle_pair_init(
    gateway: &Arc<MobileGatewayManager>,
    transport: ClientTransportKind,
    frame: PairInitFrame,
    tx: mpsc::Sender<ClientOutbound>,
    expected_client_id: Option<&str>,
) -> HandshakeOutcome {
    let host = gateway.store().identity();
    if frame.host_id != host.device_id() {
        return auth_err(AuthErrorCode::InvalidSignature, "hostId mismatch");
    }
    if let Some(expected) = expected_client_id {
        if frame.client_id != expected {
            return auth_err(
                AuthErrorCode::InvalidSignature,
                "pair_init clientId does not match authenticated relay peer",
            );
        }
    }

    let now = now_unix_secs();
    if verify_timestamp_window(frame.ts, now).is_err() {
        return auth_err(
            AuthErrorCode::ClockSkew,
            "Handshake timestamp outside +/-300s window",
        );
    }
    if frame.verify_signature().is_err() {
        return auth_err(
            AuthErrorCode::InvalidSignature,
            "Invalid pair_init Ed25519 signature",
        );
    }

    match gateway.store().consume_pair_token(&frame.pair_token, now) {
        Ok(()) => {}
        Err(PairTokenValidationError::Expired) => {
            return auth_err(AuthErrorCode::ExpiredToken, "Pairing token has expired");
        }
        Err(PairTokenValidationError::Invalid) => {
            return auth_err(
                AuthErrorCode::InvalidToken,
                "Invalid or already-used pairing token",
            );
        }
    }

    let shared = match host.x25519_diffie_hellman_b64u(&frame.client_x25519) {
        Ok(secret) => secret,
        Err(_) => {
            return auth_err(
                AuthErrorCode::InvalidSignature,
                "Invalid clientX25519 public key",
            );
        }
    };
    let session_salt = random_b64u::<32>();
    let cipher = match SessionCipher::from_shared_secret_b64u_salt(&shared, &session_salt) {
        Ok(c) => c,
        Err(_) => {
            return auth_err(
                AuthErrorCode::InvalidSignature,
                "Failed to derive session key",
            );
        }
    };

    let client_name = if frame.client_name.trim().is_empty() {
        "Mobile Device".to_string()
    } else {
        frame.client_name.trim().to_string()
    };
    if let Err(err) = gateway.store().upsert_trusted_device(
        frame.client_id.clone(),
        client_name,
        frame.client_x25519.clone(),
        now,
    ) {
        log::warn!("Failed to persist trusted mobile device: {err}");
    }

    let host_name = gateway.host_name();
    let pair_ok = PairOkFrame::new_signed(host, &frame.client_id, host_name, &session_salt, now);
    let conn_id =
        gateway.register_active_client(frame.client_id.clone(), transport, cipher.clone(), tx);

    HandshakeOutcome {
        response_frame: ProtocolFrame::PairOk(pair_ok),
        authenticated: Some(AuthenticatedSession {
            conn_id,
            client_id: frame.client_id,
            cipher,
        }),
    }
}

/// Validate an `auth_hello` resume frame against the trust store and derive an ephemeral E2EE cipher.
pub(crate) fn handle_auth_hello(
    gateway: &Arc<MobileGatewayManager>,
    transport: ClientTransportKind,
    frame: AuthHelloFrame,
    tx: mpsc::Sender<ClientOutbound>,
    expected_client_id: Option<&str>,
) -> HandshakeOutcome {
    let host = gateway.store().identity();
    if frame.host_id != host.device_id() {
        return auth_err(AuthErrorCode::InvalidSignature, "hostId mismatch");
    }
    if let Some(expected) = expected_client_id {
        if frame.client_id != expected {
            return auth_err(
                AuthErrorCode::InvalidSignature,
                "auth_hello clientId does not match authenticated relay peer",
            );
        }
    }

    let now = now_unix_secs();
    if verify_timestamp_window(frame.ts, now).is_err() {
        return auth_err(
            AuthErrorCode::ClockSkew,
            "Handshake timestamp outside +/-300s window",
        );
    }
    if frame.verify_signature().is_err() {
        return auth_err(
            AuthErrorCode::InvalidSignature,
            "Invalid auth_hello Ed25519 signature",
        );
    }
    if !gateway.store().is_trusted(&frame.client_id) {
        return auth_err(
            AuthErrorCode::UntrustedDevice,
            "Device is not paired or has been revoked",
        );
    }

    let host_eph = EphemeralX25519KeyPair::generate();
    let shared = match host_eph.diffie_hellman_b64u(&frame.client_ephemeral_x25519) {
        Ok(secret) => secret,
        Err(_) => {
            return auth_err(
                AuthErrorCode::InvalidSignature,
                "Invalid clientEphemeralX25519 public key",
            );
        }
    };
    let session_salt = random_b64u::<32>();
    let cipher = match SessionCipher::from_shared_secret_b64u_salt(&shared, &session_salt) {
        Ok(c) => c,
        Err(_) => {
            return auth_err(
                AuthErrorCode::InvalidSignature,
                "Failed to derive session key",
            );
        }
    };

    let _ = gateway.store().touch_trusted_device(&frame.client_id, now);
    let host_name = gateway.host_name();
    let auth_ok = AuthOkFrame::new_signed(
        host,
        &frame.client_id,
        host_name,
        host_eph.public_b64u(),
        &frame.client_nonce,
        &session_salt,
        now,
    );
    let conn_id =
        gateway.register_active_client(frame.client_id.clone(), transport, cipher.clone(), tx);

    HandshakeOutcome {
        response_frame: ProtocolFrame::AuthOk(auth_ok),
        authenticated: Some(AuthenticatedSession {
            conn_id,
            client_id: frame.client_id,
            cipher,
        }),
    }
}

/// Process one post-handshake protocol frame (`enc` or `ping`) for an authenticated client.
pub(crate) async fn handle_authenticated_frame(
    gateway: &Arc<MobileGatewayManager>,
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
    session: &AuthenticatedSession,
    frame: ProtocolFrame,
) -> Option<ProtocolFrame> {
    match frame {
        ProtocolFrame::Ping { ts } => Some(ProtocolFrame::Pong { ts }),
        ProtocolFrame::Pong { .. } => None,
        ProtocolFrame::Enc { .. } => {
            let env = frame.as_encrypted_envelope()?;
            let req: JsonRpcRequest = match session.cipher.open_json(&env) {
                Ok(r) => r,
                Err(err) => {
                    log::warn!(
                        "Failed to decrypt/parse mobile RPC from client {}: {err}",
                        session.client_id
                    );
                    return None;
                }
            };
            let resp = dispatch_mobile_rpc(gateway, router, events, &session.client_id, req).await;
            match session.cipher.seal_json(&resp) {
                Ok(out_env) => Some(ProtocolFrame::from(out_env)),
                Err(err) => {
                    log::warn!(
                        "Failed to encrypt mobile RPC response for client {}: {err}",
                        session.client_id
                    );
                    None
                }
            }
        }
        _ => None,
    }
}

fn auth_err(code: AuthErrorCode, message: &str) -> HandshakeOutcome {
    HandshakeOutcome {
        response_frame: ProtocolFrame::AuthError(AuthErrorFrame::new(code, message)),
        authenticated: None,
    }
}

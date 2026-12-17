//! Flint Mobile v1 wire protocol, E2EE cryptography, QR pairing, and JSON-RPC 2.0 contracts.
//!
//! Strictly aligned with `docs/mobile/protocol-v1.md` and `docs/mobile/crypto-v1-vectors.json`.

pub mod crypto;
pub mod desktop_control;
pub mod encoding;
pub mod error;
pub mod frames;
pub mod qr;
pub mod rpc;

/// Protocol version reported by `flint-relay` and QR payloads.
pub const PROTOCOL_VERSION: &str = "1";

/// Maximum WebSocket frame/message size on `flint-relay` (2 MiB).
pub const MAX_WS_MESSAGE_BYTES: usize = 2 * 1024 * 1024;

/// Default WebSocket ping interval on `flint-relay` (25 seconds).
pub const RELAY_PING_INTERVAL_SECS: u64 = 25;

/// Default idle timeout on `flint-relay` (90 seconds).
pub const RELAY_IDLE_TIMEOUT_SECS: u64 = 90;

pub use crypto::{
    canonical_auth_hello_message, canonical_auth_ok_message, canonical_pair_init_message,
    canonical_pair_ok_message, canonical_relay_auth_message, derive_session_key,
    derive_session_key_b64u_salt, now_unix_secs, open, open_envelope, random_b64u, random_bytes,
    random_pair_token_hex, seal_envelope, seal_envelope_with_nonce, seal_with_nonce,
    sign_auth_hello, sign_auth_ok, sign_pair_init, sign_pair_ok, sign_relay_auth,
    validate_device_id, verify_auth_hello_signature, verify_auth_ok_signature, verify_ed25519,
    verify_ed25519_b64u, verify_pair_init_signature, verify_pair_ok_signature, verify_relay_auth,
    verify_timestamp_window, EphemeralX25519KeyPair, IdentityKeyPair, IdentityKeySeeds,
    SessionCipher, SESSION_KEY_INFO, TIMESTAMP_WINDOW_SECS,
};
pub use desktop_control::{
    desktop_control_commands, MobileGatewayConfigureParams, MobileGatewayCreatePairingQrParams,
    MobileGatewayDisconnectAllResult, MobileGatewayListDevicesResult,
    MobileGatewayRevokeDeviceParams, MobileGatewayRevokeDeviceResult, MobileGatewayStatus,
    MobileGatewayTransport, MobilePairingQrResult, TrustedMobileDevice,
    MOBILE_GATEWAY_STATUS_CHANGED_EVENT,
};
pub use encoding::{
    b64u_decode, b64u_decode_array, b64u_encode, hex_decode, hex_decode_array, hex_encode,
};
pub use error::ProtocolError;
pub use frames::{
    AuthErrorCode, AuthErrorFrame, AuthHelloFrame, AuthOkFrame, EncryptedEnvelope, PairInitFrame,
    PairOkFrame, ProtocolFrame, RelayErrorCode, RelayFrame, RelayHealthResponse, RelayRole,
};
pub use qr::{PairingEndpoints, PairingQrPayload, PAIRING_QR_VERSION, PAIR_URI_PREFIX};
pub use rpc::{
    methods, ApprovalDecision, JsonRpcError, JsonRpcEventNotification, JsonRpcMessage,
    JsonRpcRequest, JsonRpcResponse, MobileAlertDismissParams, MobileAlertDismissResult,
    MobileApprovalChangedEvent, MobileApprovalItem, MobileApprovalsListParams,
    MobileApprovalsListResult, MobileApprovalsResolveParams, MobileApprovalsResolveResult,
    MobileAssistantSummary, MobileAssistantsListParams, MobileAssistantsListResult,
    MobileChatAbortParams, MobileChatAbortResult, MobileChatDeltaEvent, MobileChatSendParams,
    MobileChatSendResult, MobileChatTurn, MobileChatTurnStateEvent, MobileCockpitAlert,
    MobileCockpitMission, MobileCockpitOverviewParams, MobileCockpitOverviewResult,
    MobileCockpitUpdatedEvent, MobileEventEnvelope, MobileEventKind, MobileEventsSyncParams,
    MobileEventsSyncResult, MobileHostHeartbeatEvent, MobileHostStatusParams,
    MobileHostStatusResult, MobileJobAction, MobileJobActionParams, MobileJobActionResult,
    MobileJobDetailParams, MobileJobDetailResult, MobileJobKind, MobileJobSummary,
    MobileSessionHistoryParams, MobileSessionHistoryResult, MobileSessionSubscribeParams,
    MobileSessionSubscribeResult, MobileSessionSummary, MobileSessionsListParams,
    MobileSessionsListResult, MobileToolCallSummary, RpcId, JSONRPC_VERSION, MOBILE_EVENT_METHOD,
};

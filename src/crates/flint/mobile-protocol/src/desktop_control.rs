//! Desktop Control RPC Contract (v1) DTOs & command/event name constants.
//!
//! Strictly aligned with `docs/mobile/desktop-control-rpc-v1.md`:
//! - 6 registered daemon commands (`mobile_gateway_*`)
//! - 1 daemon -> desktop UI event (`mobile-gateway://status-changed`)
//! - 3 core data shapes (`TrustedMobileDevice`, `MobileGatewayStatus`, `MobilePairingQrResult`)
//!   plus typed request/response wrappers accepting both camelCase and snake_case inputs.

use serde::{Deserialize, Deserializer, Serialize};

/// Desktop UI status-change event emitted on `DaemonEventBus`.
pub const MOBILE_GATEWAY_STATUS_CHANGED_EVENT: &str = "mobile-gateway://status-changed";

/// Canonical `DaemonRouter` command names for the 6 Desktop Control RPCs.
pub mod desktop_control_commands {
    pub const MOBILE_GATEWAY_STATUS: &str = "mobile_gateway_status";
    pub const MOBILE_GATEWAY_CONFIGURE: &str = "mobile_gateway_configure";
    pub const MOBILE_GATEWAY_CREATE_PAIRING_QR: &str = "mobile_gateway_create_pairing_qr";
    pub const MOBILE_GATEWAY_LIST_DEVICES: &str = "mobile_gateway_list_devices";
    pub const MOBILE_GATEWAY_REVOKE_DEVICE: &str = "mobile_gateway_revoke_device";
    pub const MOBILE_GATEWAY_DISCONNECT_ALL: &str = "mobile_gateway_disconnect_all";
}

/// Active transport kind for a connected mobile client (`"lan"` | `"relay"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MobileGatewayTransport {
    Lan,
    Relay,
}

/// Trusted mobile device summary returned to Desktop UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustedMobileDevice {
    #[serde(alias = "client_id")]
    pub client_id: String,
    #[serde(alias = "client_name")]
    pub client_name: String,
    #[serde(alias = "paired_at")]
    pub paired_at: i64,
    #[serde(alias = "last_seen_at")]
    pub last_seen_at: i64,
    pub online: bool,
    pub transport: Option<MobileGatewayTransport>,
}

/// Live gateway status snapshot returned by `mobile_gateway_status`,
/// `mobile_gateway_configure`, and `mobile-gateway://status-changed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileGatewayStatus {
    pub enabled: bool,
    #[serde(alias = "lan_listening")]
    pub lan_listening: bool,
    #[serde(alias = "lan_port")]
    pub lan_port: u16,
    #[serde(alias = "lan_urls")]
    pub lan_urls: Vec<String>,
    #[serde(alias = "relay_url")]
    pub relay_url: Option<String>,
    #[serde(alias = "relay_connected")]
    pub relay_connected: bool,
    #[serde(alias = "host_id")]
    pub host_id: String,
    #[serde(alias = "host_name")]
    pub host_name: String,
    #[serde(alias = "connected_client_ids")]
    pub connected_client_ids: Vec<String>,
    #[serde(alias = "trusted_devices")]
    pub trusted_devices: Vec<TrustedMobileDevice>,
    #[serde(alias = "last_error")]
    pub last_error: Option<String>,
}

/// Pairing QR code payload returned by `mobile_gateway_create_pairing_qr`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobilePairingQrResult {
    #[serde(alias = "qr_uri")]
    pub qr_uri: String,
    #[serde(alias = "qr_svg")]
    pub qr_svg: String,
    #[serde(alias = "pair_token")]
    pub pair_token: String,
    #[serde(alias = "expires_at")]
    pub expires_at: i64,
    #[serde(alias = "lan_urls")]
    pub lan_urls: Vec<String>,
    #[serde(alias = "relay_url")]
    pub relay_url: Option<String>,
}

/// Request params for `mobile_gateway_configure`.
///
/// Uses `Option<Option<String>>` for `relay_url` so omitted (`None`) preserves the current
/// value while explicit `null` (`Some(None)`) clears the configured Relay URL.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileGatewayConfigureParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, alias = "lan_port", skip_serializing_if = "Option::is_none")]
    pub lan_port: Option<u16>,
    #[serde(
        default,
        alias = "relay_url",
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub relay_url: Option<Option<String>>,
    #[serde(default, alias = "host_name", skip_serializing_if = "Option::is_none")]
    pub host_name: Option<String>,
}

fn deserialize_double_option<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Some(Option::<String>::deserialize(deserializer)?))
}

/// Request params for `mobile_gateway_create_pairing_qr`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileGatewayCreatePairingQrParams {
    #[serde(default, alias = "ttl_secs", skip_serializing_if = "Option::is_none")]
    pub ttl_secs: Option<u64>,
    #[serde(
        default,
        alias = "include_relay",
        skip_serializing_if = "Option::is_none"
    )]
    pub include_relay: Option<bool>,
}

/// Response payload for `mobile_gateway_list_devices`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileGatewayListDevicesResult {
    pub devices: Vec<TrustedMobileDevice>,
}

/// Request params for `mobile_gateway_revoke_device`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileGatewayRevokeDeviceParams {
    #[serde(alias = "client_id")]
    pub client_id: String,
}

/// Response payload for `mobile_gateway_revoke_device`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileGatewayRevokeDeviceResult {
    pub ok: bool,
    pub revoked: bool,
}

/// Response payload for `mobile_gateway_disconnect_all`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileGatewayDisconnectAllResult {
    pub ok: bool,
    pub disconnected: usize,
}

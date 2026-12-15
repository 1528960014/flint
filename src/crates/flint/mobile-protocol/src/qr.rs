use serde::{Deserialize, Serialize};
use url::Url;

use crate::{
    crypto::validate_device_id,
    encoding::{b64u_decode, b64u_decode_array, b64u_encode, hex_decode},
    error::ProtocolError,
};

/// Prefix for Flint Mobile v1 QR pairing URIs.
pub const PAIR_URI_PREFIX: &str = "flint://pair/v1?d=";

/// Supported QR pairing payload schema version.
pub const PAIRING_QR_VERSION: u8 = 1;

/// Connection endpoints advertised inside a QR pairing payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingEndpoints {
    #[serde(default)]
    pub lan: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay: Option<String>,
}

/// JSON payload embedded in `flint://pair/v1?d=<b64u(utf8(JSON))>`.
///
/// Field declaration order matches `docs/mobile/protocol-v1.md` and `crypto-v1-vectors.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingQrPayload {
    pub v: u8,
    pub host_id: String,
    pub host_name: String,
    pub host_x25519: String,
    pub pair_token: String,
    pub exp: i64,
    pub endpoints: PairingEndpoints,
}

impl PairingQrPayload {
    /// Validate payload version, keys, and pairing token format.
    pub fn validate(&self) -> Result<(), ProtocolError> {
        if self.v != PAIRING_QR_VERSION {
            return Err(ProtocolError::UnsupportedVersion(self.v));
        }
        let _ = validate_device_id(&self.host_id)?;
        let _ = b64u_decode_array::<32>(&self.host_x25519, "host_x25519")?;
        if self.pair_token.is_empty() {
            return Err(ProtocolError::InvalidPairingUri(
                "pairToken must not be empty".to_string(),
            ));
        }
        let _ = hex_decode(&self.pair_token)?;
        Ok(())
    }

    /// Encode this payload as a `flint://pair/v1?d=<b64u(utf8(JSON))>` URI.
    pub fn to_uri(&self) -> Result<String, ProtocolError> {
        self.validate()?;
        let json = serde_json::to_vec(self)?;
        Ok(format!("{PAIR_URI_PREFIX}{}", b64u_encode(&json)))
    }

    /// Parse and validate a `flint://pair/v1?d=<b64u(utf8(JSON))>` URI.
    pub fn from_uri(uri: &str) -> Result<Self, ProtocolError> {
        let parsed =
            Url::parse(uri).map_err(|err| ProtocolError::InvalidPairingUri(err.to_string()))?;
        if parsed.scheme() != "flint" || parsed.host_str() != Some("pair") || parsed.path() != "/v1"
        {
            return Err(ProtocolError::InvalidPairingUri(
                "URI must start with flint://pair/v1".to_string(),
            ));
        }
        let encoded = parsed
            .query_pairs()
            .find_map(|(k, v)| (k == "d").then(|| v.into_owned()))
            .filter(|v| !v.is_empty())
            .ok_or_else(|| {
                ProtocolError::InvalidPairingUri("missing required query parameter 'd'".to_string())
            })?;
        let raw_json = b64u_decode(&encoded)?;
        let payload: Self = serde_json::from_slice(&raw_json)?;
        payload.validate()?;
        Ok(payload)
    }
}

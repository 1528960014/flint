use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

use crate::error::ProtocolError;

/// Encode bytes using RFC 4648 URL-safe Base64 without `=` padding.
pub fn b64u_encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Decode RFC 4648 URL-safe Base64 without `=` padding.
pub fn b64u_decode(input: &str) -> Result<Vec<u8>, ProtocolError> {
    URL_SAFE_NO_PAD
        .decode(input)
        .map_err(|err| ProtocolError::InvalidBase64Url(err.to_string()))
}

/// Decode RFC 4648 URL-safe Base64 into a fixed-length byte array.
pub fn b64u_decode_array<const N: usize>(
    input: &str,
    context: &'static str,
) -> Result<[u8; N], ProtocolError> {
    let bytes = b64u_decode(input)?;
    let actual = bytes.len();
    bytes.try_into().map_err(|_| ProtocolError::InvalidLength {
        context,
        expected: N,
        actual,
    })
}

/// Encode bytes as lowercase ASCII hexadecimal.
pub fn hex_encode(bytes: &[u8]) -> String {
    hex::encode(bytes)
}

/// Decode ASCII hexadecimal into bytes.
pub fn hex_decode(input: &str) -> Result<Vec<u8>, ProtocolError> {
    hex::decode(input).map_err(|err| ProtocolError::InvalidHex(err.to_string()))
}

/// Decode ASCII hexadecimal into a fixed-length byte array.
pub fn hex_decode_array<const N: usize>(
    input: &str,
    context: &'static str,
) -> Result<[u8; N], ProtocolError> {
    let bytes = hex_decode(input)?;
    let actual = bytes.len();
    bytes.try_into().map_err(|_| ProtocolError::InvalidLength {
        context,
        expected: N,
        actual,
    })
}

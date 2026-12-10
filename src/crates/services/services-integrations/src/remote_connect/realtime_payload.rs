//! Opaque bulk data lane shared by Rust Relay hosts and controllers.
use anyhow::{bail, Context, Result};
use serde_json::Value;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const INLINE_BYTES: usize = 128 * 1024;
const MAX_BYTES: usize = 64 * 1024 * 1024;

// Admit one maximum-sized transfer, or several smaller ones. Bulk traffic
// cannot take the last slot / INLINE_BYTES of the connection's budget. Inline
// control messages need neither a download permit nor an HTTP round trip.
const BULK_DOWNLOAD_SLOTS: usize = 4;
const BULK_DOWNLOAD_BYTES: usize = MAX_BYTES;

#[derive(Default)]
struct InFlight {
    count: usize,
    bytes: usize,
}

/// Non-cloneable admission held from scheduling through body validation and
/// decoding. Dropping an unpolled/cancelled download also refunds both limits.
pub(super) struct Download {
    endpoint: reqwest::Url,
    expected: usize,
    in_flight: Arc<Mutex<InFlight>>,
}

impl Drop for Download {
    fn drop(&mut self) {
        let mut used = self.in_flight.lock().unwrap();
        used.count -= 1;
        used.bytes -= self.expected;
    }
}

#[derive(Clone)]
pub(super) struct PayloadClient {
    endpoint: reqwest::Url,
    token: String,
    in_flight: Arc<Mutex<InFlight>>,
}
impl PayloadClient {
    pub(super) fn new(base: &reqwest::Url, token: &str) -> Result<Self> {
        Ok(Self {
            endpoint: super::account::validate_authenticated_relay_url(base.as_str())?
                .join("v1/rpc/payloads")?,
            token: token.into(),
            in_flight: Arc::default(),
        })
    }
    pub(super) async fn upload_if_large(&self, value: Value) -> Result<Value> {
        let bytes = serde_json::to_vec(&value)?;
        if bytes.len() <= INLINE_BYTES {
            return Ok(value);
        }
        if bytes.len() > MAX_BYTES {
            bail!("RPC payload exceeds a transfer block; use paginated or chunked operations");
        }
        let response = super::relay_http::relay_http_client()
            .post(self.endpoint.clone())
            .bearer_auth(&self.token)
            .header("content-type", "application/octet-stream")
            .timeout(Duration::from_secs(120))
            .body(bytes)
            .send()
            .await
            .context("RPC payload upload failed")?
            .error_for_status()
            .context("RPC payload upload rejected")?;
        let reference: Value = super::relay_http::read_json(response).await?;
        validate_reference(&reference)?;
        Ok(reference)
    }
    /// Synchronous admission: never queue futures waiting for a count/byte
    /// permit in the socket receive loop. Sender clones share the same budget.
    pub(super) fn prepare_download(&self, value: &Value) -> Result<Option<Download>> {
        if value.get("$relayPayload").is_none() {
            return Ok(None);
        }
        let (id, expected) = validate_reference(value)?;
        let mut endpoint = self.endpoint.clone();
        endpoint
            .path_segments_mut()
            .map_err(|_| anyhow::anyhow!("Invalid Relay endpoint"))?
            .push(id);
        let (slots, bytes) = if expected <= INLINE_BYTES {
            (BULK_DOWNLOAD_SLOTS + 1, BULK_DOWNLOAD_BYTES + INLINE_BYTES)
        } else {
            (BULK_DOWNLOAD_SLOTS, BULK_DOWNLOAD_BYTES)
        };
        let mut used = self.in_flight.lock().unwrap();
        if used.count >= slots || used.bytes + expected > bytes {
            bail!("RPC payload download budget busy");
        }
        used.count += 1;
        used.bytes += expected;
        Ok(Some(Download {
            endpoint,
            expected,
            in_flight: self.in_flight.clone(),
        }))
    }

    pub(super) async fn resolve(&self, value: Value) -> Result<Value> {
        match self.prepare_download(&value)? {
            Some(download) => self.download(download).await,
            None => Ok(value),
        }
    }

    pub(super) async fn download(&self, download: Download) -> Result<Value> {
        let expected = download.expected;
        let mut response = super::relay_http::relay_http_client()
            .get(download.endpoint.clone())
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(120))
            .send()
            .await
            .context("RPC payload download failed")?
            .error_for_status()
            .context("RPC payload download rejected")?;
        if response
            .content_length()
            .is_some_and(|size| size != expected as u64)
        {
            bail!("Relay payload length mismatch");
        }
        let mut bytes = Vec::with_capacity(expected.min(INLINE_BYTES));
        while let Some(chunk) = response.chunk().await? {
            if chunk.len() > expected.saturating_sub(bytes.len()) {
                bail!("Relay payload length mismatch");
            }
            bytes.extend_from_slice(&chunk);
        }
        if bytes.len() != expected {
            bail!("Incomplete Relay payload transfer");
        }
        Ok(serde_json::from_slice(&bytes)?)
    }
}

fn validate_reference(value: &Value) -> Result<(&str, usize)> {
    let reference = &value["$relayPayload"];
    let id = reference["id"]
        .as_str()
        .filter(|id| uuid::Uuid::parse_str(id).is_ok())
        .ok_or_else(|| anyhow::anyhow!("Invalid Relay payload id"))?;
    let size = reference["bytes"]
        .as_u64()
        .filter(|size| *size > 0 && *size <= MAX_BYTES as u64)
        .ok_or_else(|| anyhow::anyhow!("Invalid Relay payload size"))?;
    Ok((id, size as usize))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn client() -> PayloadClient {
        PayloadClient::new(&"http://127.0.0.1/".parse().unwrap(), "token").unwrap()
    }

    fn reference(bytes: usize) -> Value {
        json!({"$relayPayload": {"id": uuid::Uuid::new_v4(), "bytes": bytes}})
    }

    #[test]
    fn count_and_bytes_are_shared_by_clones_not_epochs_and_leave_control_room() {
        for (count, size) in [(BULK_DOWNLOAD_SLOTS, INLINE_BYTES + 1), (1, MAX_BYTES)] {
            let connection = client();
            let sender = connection.clone();
            let held: Vec<_> = (0..count)
                .map(|_| {
                    connection
                        .prepare_download(&reference(size))
                        .unwrap()
                        .unwrap()
                })
                .collect();
            assert!(sender
                .prepare_download(&reference(INLINE_BYTES + 1))
                .is_err());
            // One small referenced message still fits. A hostile small
            // reference cannot bypass the hard cap by using the reserve twice.
            let reserved = sender
                .prepare_download(&reference(INLINE_BYTES))
                .unwrap()
                .unwrap();
            assert!(connection
                .prepare_download(&reference(INLINE_BYTES))
                .is_err());
            assert!(connection
                .prepare_download(&json!({"control":true}))
                .unwrap()
                .is_none());
            assert!(client().prepare_download(&reference(MAX_BYTES)).is_ok());
            drop(reserved);
            drop(held);
            assert!(sender
                .prepare_download(&reference(MAX_BYTES))
                .unwrap()
                .is_some());
        }
    }

    #[test]
    fn references_cannot_select_a_url_or_escape_payload_route() {
        for id in [
            "../../account",
            "https://example.com/secret",
            "?token=x",
            "",
        ] {
            assert!(validate_reference(&json!({"$relayPayload":{"id":id,"bytes":1}})).is_err());
        }
        let id = uuid::Uuid::new_v4().to_string();
        assert!(
            validate_reference(&json!({"$relayPayload":{"id":id,"bytes":MAX_BYTES+1}})).is_err()
        );
        assert!(validate_reference(&json!({"$relayPayload":{"id":id,"bytes":10}})).is_ok());
    }
}

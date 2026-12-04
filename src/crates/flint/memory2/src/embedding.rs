//! Embedding providers for semantic memory retrieval.
//!
//! Cloud embedding is opt-in and off by default. The client speaks the OpenAI
//! `/embeddings` shape (compatible with most gateways) and is built without
//! reqwest's `json` feature, so request and response bodies are encoded with
//! `serde_json` directly.
//!
//! Every failure is either a transport failure or a provider rejection, and the
//! caller degrades to keyword retrieval in both cases. Missing configuration is
//! never an error: it maps to [`MemoryError::EmbeddingUnavailable`].

use std::time::Duration;

use log::debug;
use serde::{Deserialize, Serialize};

use crate::error::{MemoryError, MemoryResult};
use crate::sqlite_index::entry_content_hash;
use crate::text::sha256_hex;
use crate::types::{CloudEmbeddingSettings, MemoryEntry};

const EMBEDDING_PATH_SUFFIX: &str = "/embeddings";
const MAX_ERROR_BODY_CHARS: usize = 400;
const PROBE_TEXT: &str = "flint memory embedding probe";

/// One embedding backend. Implementations are object-safe so the engine can
/// hold `Arc<dyn EmbeddingProvider>` behind a settings lock.
#[async_trait::async_trait]
pub trait EmbeddingProvider: Send + Sync {
    fn model(&self) -> &str;
    fn fingerprint(&self) -> String;
    fn dimensions(&self) -> Option<usize>;
    async fn embed(&self, inputs: &[String]) -> MemoryResult<Vec<Vec<f32>>>;
}

pub fn provider_fingerprint(model: &str, dimensions: Option<usize>) -> String {
    match dimensions {
        Some(dimensions) => format!("{model}|{dimensions}"),
        None => format!("{model}|auto"),
    }
}

fn normalize_endpoint(endpoint: &str) -> String {
    let trimmed = endpoint.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    // Split the query/fragment before appending the API path. Otherwise an
    // endpoint such as `https://gateway/v1?tenant=x` becomes invalid URL text.
    let (path, tail) = match trimmed.find(|character| character == '?' || character == '#') {
        Some(index) => trimmed.split_at(index),
        None => (trimmed, ""),
    };
    let path = path.trim_end_matches('/');
    let normalized = if path.ends_with(EMBEDDING_PATH_SUFFIX) {
        path.to_string()
    } else if path.ends_with("/v1") {
        format!("{path}{EMBEDDING_PATH_SUFFIX}")
    } else {
        format!("{path}/v1{EMBEDDING_PATH_SUFFIX}")
    };
    format!("{normalized}{tail}")
}

#[derive(Debug, Serialize)]
struct EmbeddingRequestBody<'a> {
    model: &'a str,
    input: &'a [String],
    #[serde(skip_serializing_if = "Option::is_none")]
    dimensions: Option<usize>,
    encoding_format: &'static str,
}

#[derive(Debug, Deserialize)]
struct EmbeddingResponseBody {
    #[serde(default)]
    data: Vec<EmbeddingDatum>,
    #[serde(default)]
    model: Option<String>,
}

#[derive(Debug, Deserialize)]
struct EmbeddingDatum {
    #[serde(default)]
    embedding: Vec<f32>,
    #[serde(default)]
    index: Option<usize>,
}

pub struct OpenAiEmbeddingClient {
    client: reqwest::Client,
    endpoint: String,
    model: String,
    fingerprint: String,
    dimensions: Option<usize>,
    api_key: String,
    batch_size: usize,
}

fn is_loopback_endpoint(endpoint: &str) -> bool {
    let trimmed = endpoint.trim().to_ascii_lowercase();
    let without_scheme = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .unwrap_or(&trimmed);
    let host_port = without_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    let host = if host_port.starts_with('[') {
        host_port
            .split(']')
            .next()
            .unwrap_or_default()
            .trim_start_matches('[')
    } else {
        host_port.split(':').next().unwrap_or_default()
    };
    matches!(host, "localhost" | "127.0.0.1" | "::1")
}

impl OpenAiEmbeddingClient {
    pub fn from_settings(
        settings: &CloudEmbeddingSettings,
        api_key: impl Into<String>,
    ) -> MemoryResult<Self> {
        let settings = settings.clone().normalized();
        if settings.endpoint.is_empty() {
            return Err(MemoryError::EmbeddingUnavailable {
                reason: "cloud embedding endpoint is not configured".to_string(),
            });
        }
        if settings.model.is_empty() {
            return Err(MemoryError::EmbeddingUnavailable {
                reason: "cloud embedding model is not configured".to_string(),
            });
        }
        let api_key = api_key.into();
        if api_key.trim().is_empty() && !is_loopback_endpoint(&settings.endpoint) {
            return Err(MemoryError::EmbeddingUnavailable {
                reason: "cloud embedding API key is not configured".to_string(),
            });
        }
        openbitfun_services_core::tls_provider::ensure_ring_crypto_provider();
        let timeout = Duration::from_millis(settings.timeout_ms.max(500));
        let endpoint = normalize_endpoint(&settings.endpoint);
        let client = reqwest::Client::builder()
            .timeout(timeout)
            .connect_timeout(timeout.min(Duration::from_secs(10)))
            .user_agent("Flint-Memory/2.0")
            .build()
            .map_err(|error| MemoryError::EmbeddingTransport {
                reason: format!("failed to build the embedding HTTP client: {error}"),
            })?;
        // Endpoint is part of the fingerprint: two gateways can expose the same
        // model name with different vectors, and stale vectors must not rank.
        // Hash it so a credential embedded in a gateway URL never lands in the
        // index metadata verbatim.
        let fingerprint = format!(
            "{}|{}",
            sha256_hex(endpoint.as_bytes()),
            provider_fingerprint(&settings.model, settings.dimensions)
        );
        Ok(Self {
            client,
            endpoint,
            fingerprint,
            model: settings.model,
            dimensions: settings.dimensions,
            api_key,
            batch_size: settings.batch_size.clamp(1, 256),
        })
    }

    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    async fn embed_batch(&self, inputs: &[String]) -> MemoryResult<Vec<Vec<f32>>> {
        match self.embed_batch_with_dimensions(inputs, self.dimensions).await {
            Err(MemoryError::EmbeddingRejected { status: 400, ref body })
                if self.dimensions.is_some()
                    && (body.to_ascii_lowercase().contains("matryoshka")
                        || body.to_ascii_lowercase().contains("dimension")) =>
            {
                debug!(
                    "memory: provider {} rejected explicit dimensions; retrying with model default dimensions",
                    self.model
                );
                self.embed_batch_with_dimensions(inputs, None).await
            }
            other => other,
        }
    }

    async fn embed_batch_with_dimensions(
        &self,
        inputs: &[String],
        dimensions: Option<usize>,
    ) -> MemoryResult<Vec<Vec<f32>>> {
        let body = EmbeddingRequestBody {
            model: &self.model,
            input: inputs,
            dimensions,
            encoding_format: "float",
        };
        let encoded = serde_json::to_vec(&body)?;
        let mut request_builder = self
            .client
            .post(self.endpoint.as_str())
            .header(reqwest::header::CONTENT_TYPE, "application/json");
        if !self.api_key.trim().is_empty() {
            request_builder = request_builder.header(
                reqwest::header::AUTHORIZATION,
                format!("Bearer {}", self.api_key.trim()),
            );
        }
        let response = request_builder
            .body(encoded)
            .send()
            .await
            .map_err(|error| {
                let reason = if error.is_timeout() {
                    "embedding request timed out".to_string()
                } else if error.is_connect() {
                    format!("embedding endpoint is unreachable: {error}")
                } else {
                    format!("embedding request failed: {error}")
                };
                MemoryError::EmbeddingTransport { reason }
            })?;

        let status = response.status();
        let bytes = response
            .bytes()
            .await
            .map_err(|error| MemoryError::EmbeddingTransport {
                reason: format!("failed to read the embedding response: {error}"),
            })?;
        if !status.is_success() {
            let body = String::from_utf8_lossy(&bytes)
                .chars()
                .take(MAX_ERROR_BODY_CHARS)
                .collect::<String>();
            return Err(MemoryError::EmbeddingRejected {
                status: status.as_u16(),
                body,
            });
        }

        let parsed: EmbeddingResponseBody =
            serde_json::from_slice(&bytes).map_err(|error| MemoryError::EmbeddingResponse {
                reason: format!("embedding response is not valid JSON: {error}"),
            })?;
        let mut data = parsed.data;
        let indexed = data.iter().filter(|datum| datum.index.is_some()).count();
        if indexed > 0 {
            // Either every embedding carries an index or none does. Mixed or
            // duplicate indices cannot be mapped back to the request inputs.
            if indexed != data.len() {
                return Err(MemoryError::EmbeddingResponse {
                    reason: "embedding response mixes indexed and unindexed items".to_string(),
                });
            }
            data.sort_by_key(|datum| datum.index.unwrap_or(0));
            if data
                .iter()
                .enumerate()
                .any(|(position, datum)| datum.index != Some(position))
            {
                return Err(MemoryError::EmbeddingResponse {
                    reason: "embedding response indices are not a permutation of the request"
                        .to_string(),
                });
            }
        }
        if data.len() != inputs.len() {
            return Err(MemoryError::EmbeddingResponse {
                reason: format!(
                    "expected {} embeddings for model {} but received {}",
                    inputs.len(),
                    parsed.model.as_deref().unwrap_or(&self.model),
                    data.len()
                ),
            });
        }

        let mut vectors = Vec::with_capacity(data.len());
        let mut expected_dimensions = dimensions;
        for (position, datum) in data.into_iter().enumerate() {
            if datum.embedding.is_empty() {
                return Err(MemoryError::EmbeddingResponse {
                    reason: format!("embedding {} is empty", position),
                });
            }
            match expected_dimensions {
                Some(expected) if expected != datum.embedding.len() => {
                    return Err(MemoryError::EmbeddingResponse {
                        reason: format!(
                            "embedding {position} has {} dimensions but the configuration expects {expected}",
                            datum.embedding.len()
                        ),
                    });
                }
                Some(_) => {}
                None => {
                    expected_dimensions = Some(datum.embedding.len());
                }
            }
            vectors.push(datum.embedding);
        }
        Ok(vectors)
    }
}

#[async_trait::async_trait]
impl EmbeddingProvider for OpenAiEmbeddingClient {
    fn model(&self) -> &str {
        &self.model
    }

    fn fingerprint(&self) -> String {
        self.fingerprint.clone()
    }

    fn dimensions(&self) -> Option<usize> {
        self.dimensions
    }

    async fn embed(&self, inputs: &[String]) -> MemoryResult<Vec<Vec<f32>>> {
        if inputs.is_empty() {
            return Ok(Vec::new());
        }
        let mut vectors = Vec::with_capacity(inputs.len());
        for chunk in inputs.chunks(self.batch_size) {
            let mut batch = self.embed_batch(chunk).await?;
            vectors.append(&mut batch);
        }
        debug!(
            "memory: embedded {} texts with model {}",
            inputs.len(),
            self.model
        );
        Ok(vectors)
    }
}

/// Deterministic offline provider for tests and for exercising the index
/// without network access. Not a semantic model: vectors are hash-derived.
pub struct HashEmbeddingProvider {
    model: String,
    dimensions: usize,
}

impl HashEmbeddingProvider {
    pub fn new(dimensions: usize) -> Self {
        Self {
            model: "hash-embedding".to_string(),
            dimensions: dimensions.max(8),
        }
    }
}

#[async_trait::async_trait]
impl EmbeddingProvider for HashEmbeddingProvider {
    fn model(&self) -> &str {
        &self.model
    }

    fn fingerprint(&self) -> String {
        provider_fingerprint(&self.model, Some(self.dimensions))
    }

    fn dimensions(&self) -> Option<usize> {
        Some(self.dimensions)
    }

    async fn embed(&self, inputs: &[String]) -> MemoryResult<Vec<Vec<f32>>> {
        let mut vectors = Vec::with_capacity(inputs.len());
        for input in inputs {
            let mut vector = Vec::with_capacity(self.dimensions);
            let mut counter = 0u32;
            while vector.len() < self.dimensions {
                let bytes = sha256_hex(format!("{counter}|{input}").as_bytes());
                for chunk in bytes.as_bytes().chunks(8) {
                    if vector.len() == self.dimensions {
                        break;
                    }
                    let value = u32::from_str_radix(std::str::from_utf8(chunk).unwrap_or("0"), 16)
                        .unwrap_or(0);
                    vector.push(value as f32 / u32::MAX as f32);
                }
                counter += 1;
            }
            normalize(&mut vector);
            vectors.push(vector);
        }
        Ok(vectors)
    }
}

fn normalize(vector: &mut [f32]) {
    let magnitude = vector.iter().map(|value| value * value).sum::<f32>().sqrt();
    if magnitude > f32::EPSILON {
        for value in vector.iter_mut() {
            *value /= magnitude;
        }
    }
}

/// Embed a set of entries, returning `(entry_id, content_hash, vector)` rows
/// that the index stores directly. The hash is the same hash the index compares
/// against, so an unchanged entry is never re-embedded.
pub async fn embed_entries(
    provider: &dyn EmbeddingProvider,
    entries: &[MemoryEntry],
) -> MemoryResult<Vec<(String, String, Vec<f32>)>> {
    if entries.is_empty() {
        return Ok(Vec::new());
    }
    let texts: Vec<String> = entries.iter().map(|entry| entry.text.clone()).collect();
    let vectors = provider.embed(&texts).await?;
    if vectors.len() != entries.len() {
        return Err(MemoryError::EmbeddingResponse {
            reason: format!(
                "provider returned {} vectors for {} entries",
                vectors.len(),
                entries.len()
            ),
        });
    }
    let mut rows = Vec::with_capacity(entries.len());
    for (entry, vector) in entries.iter().zip(vectors.into_iter()) {
        let hash = entry_content_hash(entry)?;
        rows.push((entry.id.clone(), hash, vector));
    }
    Ok(rows)
}

pub fn probe_text() -> &'static str {
    PROBE_TEXT
}

use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use ed25519_dalek::{Signature, VerifyingKey};
use flint_mobile_protocol::{
    b64u_decode, b64u_decode_array, b64u_encode, hex_encode, now_unix_secs, random_bytes,
    validate_device_id, IdentityKeyPair,
};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    error::{CollabProtocolError, CollabProtocolResult},
    COLLAB_INVITE_URI_PREFIX, COLLAB_PROTOCOL_VERSION,
};

type HmacSha256 = Hmac<Sha256>;

/// Wire frame tag for encrypted room event envelopes.
pub const COLLAB_EVENT_TAG: &str = "room_event";

const HKDF_ROUTING_KEY_INFO: &[u8] = b"flint-collab-v1/room-routing-key";
const HKDF_KEY_WRAP_INFO: &[u8] = b"flint-collab-v1/key-wrap";
const ROOM_AUTH_TAG_DOMAIN: &[u8] = b"flint-collab-v1/room-access-tag";
const ENVELOPE_AAD_DOMAIN: &str = "flint-collab-v1";
const MAX_PREV_HEADS: usize = 32;
const MAX_RELAY_URLS: usize = 8;

/// Length-prefixed canonical binary writer eliminating delimiter-ambiguity attacks (P2-01).
#[derive(Default)]
struct CanonicalWriter {
    buf: Vec<u8>,
}

impl CanonicalWriter {
    fn new(domain: &str) -> Self {
        let mut w = Self {
            buf: Vec::with_capacity(256),
        };
        w.write_str(domain);
        w
    }

    fn write_u32(&mut self, v: u32) {
        self.buf.extend_from_slice(&v.to_be_bytes());
    }

    fn write_u64(&mut self, v: u64) {
        self.buf.extend_from_slice(&v.to_be_bytes());
    }

    fn write_i64(&mut self, v: i64) {
        self.buf.extend_from_slice(&v.to_be_bytes());
    }

    fn write_bytes(&mut self, data: &[u8]) {
        self.write_u32(data.len() as u32);
        self.buf.extend_from_slice(data);
    }

    fn write_str(&mut self, s: &str) {
        self.write_bytes(s.as_bytes());
    }

    fn write_opt_str(&mut self, s: Option<&str>) {
        match s {
            Some(v) => {
                self.buf.push(1);
                self.write_str(v);
            }
            None => self.buf.push(0),
        }
    }

    fn write_str_list(&mut self, items: &[String]) {
        self.write_u32(items.len() as u32);
        for item in items {
            self.write_str(item);
        }
    }

    fn finish(self) -> Vec<u8> {
        self.buf
    }
}

/// Constant-time byte slice equality.
pub fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&a, &b) in left.iter().zip(right.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

/// Strict Ed25519 signature verification rejecting weak/small-order keys and malleable signatures (P2-02).
pub fn verify_ed25519_strict(
    device_id_b64u: &str,
    message: &[u8],
    sig_b64u: &str,
    context: &'static str,
) -> CollabProtocolResult<()> {
    let pk_bytes = b64u_decode_array::<32>(device_id_b64u, "device_id")?;
    let verifying_key = VerifyingKey::from_bytes(&pk_bytes)
        .map_err(|_| CollabProtocolError::InvalidSignature { context })?;
    if verifying_key.is_weak() {
        return Err(CollabProtocolError::InvalidSignature { context });
    }
    let sig_bytes = b64u_decode_array::<64>(sig_b64u, "signature")?;
    let sig = Signature::from_bytes(&sig_bytes);
    verifying_key
        .verify_strict(message, &sig)
        .map_err(|_| CollabProtocolError::InvalidSignature { context })
}

fn ensure_contributory_shared_secret(shared: &[u8; 32]) -> CollabProtocolResult<()> {
    if shared.iter().all(|&b| b == 0) {
        return Err(CollabProtocolError::KeyDerivationFailed);
    }
    Ok(())
}

/// Strong validated Room ID type preventing path traversal, separators, drive letters, and
/// non-canonical whitespace from ever reaching filesystem path joins (P0-08).
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct RoomId(String);

impl RoomId {
    pub fn parse(raw: &str) -> CollabProtocolResult<Self> {
        if raw.len() < 3
            || raw.len() > 96
            || raw != raw.trim()
            || raw.contains("..")
            || !raw
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        {
            return Err(CollabProtocolError::InvalidRoomId(raw.to_string()));
        }
        Ok(Self(raw.to_string()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl AsRef<str> for RoomId {
    fn as_ref(&self) -> &str {
        self.as_str()
    }
}

impl std::fmt::Display for RoomId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl TryFrom<String> for RoomId {
    type Error = CollabProtocolError;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(&value)
    }
}

impl From<RoomId> for String {
    fn from(value: RoomId) -> Self {
        value.0
    }
}

/// Generate a random 128-bit URL-safe room ID (`rm_<22-char-b64u>`).
pub fn generate_room_id() -> String {
    format!("rm_{}", b64u_encode(&random_bytes::<16>()))
}

/// Generate a fresh 32-byte symmetric Epoch Group Key (`room_key[epoch]`).
pub fn generate_room_key() -> [u8; 32] {
    random_bytes::<32>()
}

/// Validate a room identifier using [`RoomId::parse`].
pub fn validate_room_id(room_id: &str) -> CollabProtocolResult<()> {
    RoomId::parse(room_id).map(|_| ())
}

fn validate_relay_urls(urls: &[String]) -> CollabProtocolResult<()> {
    if urls.len() > MAX_RELAY_URLS {
        return Err(CollabProtocolError::InvalidInviteToken(
            "too many relay URLs".to_string(),
        ));
    }
    for raw in urls {
        if raw != raw.trim() || raw.is_empty() || raw.len() > 512 || raw.chars().any(char::is_control) {
            return Err(CollabProtocolError::InvalidInviteToken(
                "invalid relay URL format".to_string(),
            ));
        }
        let parsed = url::Url::parse(raw).map_err(|_| {
            CollabProtocolError::InvalidInviteToken("malformed relay URL".to_string())
        })?;
        if !matches!(parsed.scheme(), "ws" | "wss" | "http" | "https") || parsed.host_str().is_none()
        {
            return Err(CollabProtocolError::InvalidInviteToken(
                "unsupported relay URL scheme".to_string(),
            ));
        }
    }
    Ok(())
}

fn validate_prev_heads(prev_heads: &[String]) -> CollabProtocolResult<()> {
    if prev_heads.len() > MAX_PREV_HEADS {
        return Err(CollabProtocolError::InvalidSignature {
            context: "prev_heads_limit",
        });
    }
    for h in prev_heads {
        if h.is_empty()
            || h.len() > 128
            || !h
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        {
            return Err(CollabProtocolError::InvalidSignature {
                context: "prev_heads_format",
            });
        }
    }
    Ok(())
}

/// Derive a 32-byte routing key from an initial seed or room key material.
pub fn derive_room_routing_key(
    room_id: &str,
    routing_seed: &[u8; 32],
) -> CollabProtocolResult<[u8; 32]> {
    validate_room_id(room_id)?;
    let hk = Hkdf::<Sha256>::new(Some(room_id.as_bytes()), routing_seed);
    let mut out = [0u8; 32];
    hk.expand(HKDF_ROUTING_KEY_INFO, &mut out)
        .map_err(|_| CollabProtocolError::KeyDerivationFailed)?;
    Ok(out)
}

/// Compute the deterministic room subscription isolation tag (`room_auth_tag`)
/// presented to `flint-relay-server` `/v2/room`.
pub fn compute_room_auth_tag(room_id: &str, routing_key: &[u8; 32]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(ROOM_AUTH_TAG_DOMAIN);
    hasher.update(b"\n");
    hasher.update(room_id.as_bytes());
    hasher.update(b"\n");
    hasher.update(routing_key);
    let digest: [u8; 32] = hasher.finalize().into();
    b64u_encode(&digest)
}

/// Canonical payload signed by a host when authenticating to `flint-relay-server` `/v2/room`.
pub fn canonical_room_relay_auth_message(device_id: &str, challenge_b64u: &str) -> String {
    format!("flint-collab-relay-v2\n{device_id}\n{challenge_b64u}")
}

/// Sign a `/v2/room` relay authentication challenge with the host Ed25519 identity key.
pub fn sign_room_relay_auth(identity: &IdentityKeyPair, challenge_b64u: &str) -> String {
    let msg = canonical_room_relay_auth_message(&identity.device_id(), challenge_b64u);
    identity.sign_b64u(msg.as_bytes())
}

/// Verify a `/v2/room` relay authentication signature strictly.
pub fn verify_room_relay_auth(
    device_id: &str,
    challenge_b64u: &str,
    signature_b64u: &str,
) -> CollabProtocolResult<()> {
    let msg = canonical_room_relay_auth_message(device_id, challenge_b64u);
    verify_ed25519_strict(device_id, msg.as_bytes(), signature_b64u, "room_relay_auth")
}

// ---------------------------------------------------------------------------
// Out-of-band Signed Invite Token & Blind-Relay-Safe Join Handshake (P0-04)
// ---------------------------------------------------------------------------

/// Out-of-band signed invitation package (URI / QR) used to join a Collab Room.
///
/// Security model (P0-04):
/// - `invite_secret` is a 32-byte out-of-band secret carried ONLY inside this URI/QR and NEVER
///   transmitted over the blind Relay.
/// - The invitee proves possession of `invite_secret` via an HMAC-SHA256 `join_proof` bound to
///   `(room_id, invite_id, inviter_device_id, joiner_device_id, joiner_x25519, joiner_nonce, ts)`.
/// - An untrusted Relay observing `JoinRequest` cannot learn `invite_secret` and cannot forge a
///   `JoinRequest` for its own keypair.
/// - Optionally binds `target_device_id` to restrict redemption to one specific invitee device.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollabInviteToken {
    #[serde(default = "default_v1")]
    pub v: u32,
    pub room_id: String,
    #[serde(default)]
    pub room_name: String,
    #[serde(default)]
    pub relay_urls: Vec<String>,
    pub inviter_device_id: String,
    pub inviter_x25519: String,
    /// Base64url 32-byte routing key so the invitee can compute `room_auth_tag` for the handshake.
    pub routing_key: String,
    /// 16-byte hex public invitation identifier (non-secret; safe to reference in `JoinRequest`).
    #[serde(alias = "inviteNonce")]
    pub invite_id: String,
    /// Base64url 32-byte out-of-band secret used to compute HMAC `join_proof` (NEVER sent to Relay).
    pub invite_secret: String,
    /// Optional pre-bound target invitee Ed25519 device ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_device_id: Option<String>,
    /// Unix timestamp in seconds when this invite expires.
    pub expires_at: i64,
    /// Base64url Ed25519 signature by `inviter_device_id`.
    pub sig: String,
}

fn default_v1() -> u32 {
    COLLAB_PROTOCOL_VERSION
}

/// Canonical length-prefixed signing bytes for `CollabInviteToken`.
#[allow(clippy::too_many_arguments)]
pub fn canonical_invite_signing_bytes(
    v: u32,
    room_id: &str,
    room_name: &str,
    relay_urls: &[String],
    inviter_device_id: &str,
    inviter_x25519: &str,
    routing_key: &str,
    invite_id: &str,
    invite_secret: &str,
    target_device_id: Option<&str>,
    expires_at: i64,
) -> Vec<u8> {
    let mut w = CanonicalWriter::new("flint-collab-invite-v2");
    w.write_u32(v);
    w.write_str(room_id);
    w.write_str(room_name);
    w.write_str_list(relay_urls);
    w.write_str(inviter_device_id);
    w.write_str(inviter_x25519);
    w.write_str(routing_key);
    w.write_str(invite_id);
    w.write_str(invite_secret);
    w.write_opt_str(target_device_id);
    w.write_i64(expires_at);
    w.finish()
}

impl CollabInviteToken {
    /// Create and sign a new out-of-band invite token (open to any device possessing the URI).
    pub fn create_signed(
        inviter: &IdentityKeyPair,
        room_id: impl Into<String>,
        room_name: impl Into<String>,
        relay_urls: Vec<String>,
        routing_key: &[u8; 32],
        expires_at: i64,
    ) -> CollabProtocolResult<Self> {
        Self::create_signed_targeted(
            inviter,
            room_id,
            room_name,
            relay_urls,
            routing_key,
            expires_at,
            None,
        )
    }

    /// Create and sign an out-of-band invite token optionally pre-bound to `target_device_id`.
    #[allow(clippy::too_many_arguments)]
    pub fn create_signed_targeted(
        inviter: &IdentityKeyPair,
        room_id: impl Into<String>,
        room_name: impl Into<String>,
        relay_urls: Vec<String>,
        routing_key: &[u8; 32],
        expires_at: i64,
        target_device_id: Option<String>,
    ) -> CollabProtocolResult<Self> {
        let room_id = room_id.into();
        validate_room_id(&room_id)?;
        validate_relay_urls(&relay_urls)?;
        if let Some(ref target) = target_device_id {
            validate_device_id(target)?;
        }
        let room_name = room_name.into();
        let invite_id = hex_encode(&random_bytes::<16>());
        let invite_secret = b64u_encode(&random_bytes::<32>());
        let routing_key_b64u = b64u_encode(routing_key);
        let inviter_device_id = inviter.device_id();
        let inviter_x25519 = inviter.x25519_public_b64u();
        let msg = canonical_invite_signing_bytes(
            COLLAB_PROTOCOL_VERSION,
            &room_id,
            &room_name,
            &relay_urls,
            &inviter_device_id,
            &inviter_x25519,
            &routing_key_b64u,
            &invite_id,
            &invite_secret,
            target_device_id.as_deref(),
            expires_at,
        );
        let sig = inviter.sign_b64u(&msg);
        Ok(Self {
            v: COLLAB_PROTOCOL_VERSION,
            room_id,
            room_name,
            relay_urls,
            inviter_device_id,
            inviter_x25519,
            routing_key: routing_key_b64u,
            invite_id,
            invite_secret,
            target_device_id,
            expires_at,
            sig,
        })
    }

    /// Verify signature, public keys, routing key length, secret length, relay URLs, and expiry.
    pub fn verify(&self, now_secs: i64) -> CollabProtocolResult<()> {
        if self.v != COLLAB_PROTOCOL_VERSION {
            return Err(CollabProtocolError::InvalidInviteToken(format!(
                "unsupported invite version {}",
                self.v
            )));
        }
        validate_room_id(&self.room_id)?;
        validate_relay_urls(&self.relay_urls)?;
        validate_device_id(&self.inviter_device_id)?;
        if let Some(ref target) = self.target_device_id {
            validate_device_id(target)?;
        }
        let _ = b64u_decode_array::<32>(&self.inviter_x25519, "inviter_x25519")?;
        let _ = b64u_decode_array::<32>(&self.routing_key, "routing_key")?;
        let _ = b64u_decode_array::<32>(&self.invite_secret, "invite_secret")?;
        if self.invite_id.trim().len() < 16 {
            return Err(CollabProtocolError::InvalidInviteToken(
                "invite_id is too short".to_string(),
            ));
        }
        if now_secs > self.expires_at {
            return Err(CollabProtocolError::InviteExpired {
                expires_at: self.expires_at,
                now: now_secs,
            });
        }
        let msg = canonical_invite_signing_bytes(
            self.v,
            &self.room_id,
            &self.room_name,
            &self.relay_urls,
            &self.inviter_device_id,
            &self.inviter_x25519,
            &self.routing_key,
            &self.invite_id,
            &self.invite_secret,
            self.target_device_id.as_deref(),
            self.expires_at,
        );
        verify_ed25519_strict(
            &self.inviter_device_id,
            &msg,
            &self.sig,
            "collab_invite_token",
        )
    }

    /// Decode the 32-byte routing key carried by the invite token.
    pub fn routing_key_bytes(&self) -> CollabProtocolResult<[u8; 32]> {
        Ok(b64u_decode_array::<32>(&self.routing_key, "routing_key")?)
    }

    /// Decode the 32-byte out-of-band invite secret carried by the invite token.
    pub fn invite_secret_bytes(&self) -> CollabProtocolResult<[u8; 32]> {
        Ok(b64u_decode_array::<32>(&self.invite_secret, "invite_secret")?)
    }

    /// Encode this invite token into a portable copy-paste URI (`flint-collab:v1:<b64u_json>`).
    pub fn encode_uri(&self) -> CollabProtocolResult<String> {
        let json = serde_json::to_vec(self)?;
        Ok(format!("{COLLAB_INVITE_URI_PREFIX}{}", b64u_encode(&json)))
    }

    /// Parse a portable invite URI (or raw JSON invite object).
    pub fn decode_uri(raw: &str) -> CollabProtocolResult<Self> {
        let trimmed = raw.trim();
        if trimmed.starts_with('{') {
            return Ok(serde_json::from_str(trimmed)?);
        }
        let encoded = trimmed.strip_prefix(COLLAB_INVITE_URI_PREFIX).ok_or_else(|| {
            CollabProtocolError::InvalidInviteToken(
                "expected 'flint-collab:v1:' prefix or JSON object".to_string(),
            )
        })?;
        let bytes = b64u_decode(encoded)?;
        Ok(serde_json::from_slice(&bytes)?)
    }
}

/// Compute the HMAC-SHA256 possession proof over the invite secret bound to the joiner's
/// identity, ECDH public key, inviter identity, room ID, invite ID, and handshake nonce (P0-04).
#[allow(clippy::too_many_arguments)]
pub fn compute_join_proof(
    invite_secret: &[u8; 32],
    room_id: &str,
    invite_id: &str,
    inviter_device_id: &str,
    joiner_device_id: &str,
    joiner_x25519: &str,
    joiner_nonce: &str,
    ts: i64,
) -> String {
    let mut w = CanonicalWriter::new("flint-collab-join-proof-v2");
    w.write_str(room_id);
    w.write_str(invite_id);
    w.write_str(inviter_device_id);
    w.write_str(joiner_device_id);
    w.write_str(joiner_x25519);
    w.write_str(joiner_nonce);
    w.write_i64(ts);
    let msg = w.finish();

    let mut mac =
        <HmacSha256 as Mac>::new_from_slice(invite_secret).expect("HMAC accepts 32-byte key");
    mac.update(&msg);
    let digest = mac.finalize().into_bytes();
    b64u_encode(&digest)
}

/// Constant-time verification of a `JoinRequest`'s HMAC possession proof.
#[allow(clippy::too_many_arguments)]
pub fn verify_join_proof(
    invite_secret: &[u8; 32],
    room_id: &str,
    invite_id: &str,
    inviter_device_id: &str,
    joiner_device_id: &str,
    joiner_x25519: &str,
    joiner_nonce: &str,
    ts: i64,
    provided_proof: &str,
) -> bool {
    let expected = compute_join_proof(
        invite_secret,
        room_id,
        invite_id,
        inviter_device_id,
        joiner_device_id,
        joiner_x25519,
        joiner_nonce,
        ts,
    );
    constant_time_eq(expected.as_bytes(), provided_proof.as_bytes())
}

/// Signed request sent by a joiner to the inviter over `/v2/room`.
///
/// Notice: NEVER contains `invite_secret`. The blind Relay only observes `invite_id` and
/// the identity-bound `join_proof`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinRequest {
    pub room_id: String,
    #[serde(alias = "inviteNonce")]
    pub invite_id: String,
    pub inviter_device_id: String,
    pub joiner_device_id: String,
    pub joiner_x25519: String,
    pub display_name: String,
    pub joiner_nonce: String,
    pub join_proof: String,
    pub ts: i64,
    pub sig: String,
}

/// Canonical length-prefixed payload signed by the joiner in `JoinRequest`.
#[allow(clippy::too_many_arguments)]
pub fn canonical_join_request_signing_bytes(
    room_id: &str,
    invite_id: &str,
    inviter_device_id: &str,
    joiner_device_id: &str,
    joiner_x25519: &str,
    display_name: &str,
    joiner_nonce: &str,
    join_proof: &str,
    ts: i64,
) -> Vec<u8> {
    let mut w = CanonicalWriter::new("flint-collab-join-v2");
    w.write_str(room_id);
    w.write_str(invite_id);
    w.write_str(inviter_device_id);
    w.write_str(joiner_device_id);
    w.write_str(joiner_x25519);
    w.write_str(display_name);
    w.write_str(joiner_nonce);
    w.write_str(join_proof);
    w.write_i64(ts);
    w.finish()
}

impl JoinRequest {
    /// Construct and sign a blind-relay-safe `JoinRequest` from a verified `CollabInviteToken`.
    pub fn create_signed_from_token(
        joiner: &IdentityKeyPair,
        token: &CollabInviteToken,
        display_name: impl Into<String>,
    ) -> CollabProtocolResult<Self> {
        let secret = token.invite_secret_bytes()?;
        Self::create_signed(
            joiner,
            &token.room_id,
            &token.invite_id,
            &token.inviter_device_id,
            &secret,
            display_name,
        )
    }

    /// Construct and sign a `JoinRequest` using the out-of-band `invite_secret`.
    pub fn create_signed(
        joiner: &IdentityKeyPair,
        room_id: impl Into<String>,
        invite_id: impl Into<String>,
        inviter_device_id: impl Into<String>,
        invite_secret: &[u8; 32],
        display_name: impl Into<String>,
    ) -> CollabProtocolResult<Self> {
        let room_id = room_id.into();
        validate_room_id(&room_id)?;
        let invite_id = invite_id.into();
        let inviter_device_id = inviter_device_id.into();
        validate_device_id(&inviter_device_id)?;
        let display_name = display_name.into();
        let joiner_nonce = hex_encode(&random_bytes::<16>());
        let ts = now_unix_secs();
        let joiner_device_id = joiner.device_id();
        let joiner_x25519 = joiner.x25519_public_b64u();
        let join_proof = compute_join_proof(
            invite_secret,
            &room_id,
            &invite_id,
            &inviter_device_id,
            &joiner_device_id,
            &joiner_x25519,
            &joiner_nonce,
            ts,
        );
        let msg = canonical_join_request_signing_bytes(
            &room_id,
            &invite_id,
            &inviter_device_id,
            &joiner_device_id,
            &joiner_x25519,
            &display_name,
            &joiner_nonce,
            &join_proof,
            ts,
        );
        let sig = joiner.sign_b64u(&msg);
        Ok(Self {
            room_id,
            invite_id,
            inviter_device_id,
            joiner_device_id,
            joiner_x25519,
            display_name,
            joiner_nonce,
            join_proof,
            ts,
            sig,
        })
    }

    /// Verify Ed25519 signature, key formatting, and nonce format.
    pub fn verify(&self) -> CollabProtocolResult<()> {
        validate_room_id(&self.room_id)?;
        validate_device_id(&self.inviter_device_id)?;
        validate_device_id(&self.joiner_device_id)?;
        let _ = b64u_decode_array::<32>(&self.joiner_x25519, "joiner_x25519")?;
        if self.invite_id.trim().len() < 16 || self.joiner_nonce.trim().len() < 16 {
            return Err(CollabProtocolError::InvalidInviteToken(
                "invalid invite_id or joiner_nonce".to_string(),
            ));
        }
        let msg = canonical_join_request_signing_bytes(
            &self.room_id,
            &self.invite_id,
            &self.inviter_device_id,
            &self.joiner_device_id,
            &self.joiner_x25519,
            &self.display_name,
            &self.joiner_nonce,
            &self.join_proof,
            self.ts,
        );
        verify_ed25519_strict(&self.joiner_device_id, &msg, &self.sig, "join_request")
    }

    /// Verify BOTH Ed25519 signature AND the out-of-band `invite_secret` HMAC proof.
    pub fn verify_with_secret(
        &self,
        expected_inviter_device_id: &str,
        invite_secret: &[u8; 32],
    ) -> CollabProtocolResult<()> {
        self.verify()?;
        if self.inviter_device_id != expected_inviter_device_id {
            return Err(CollabProtocolError::InvalidSignature {
                context: "join_request_inviter_mismatch",
            });
        }
        if !verify_join_proof(
            invite_secret,
            &self.room_id,
            &self.invite_id,
            &self.inviter_device_id,
            &self.joiner_device_id,
            &self.joiner_x25519,
            &self.joiner_nonce,
            self.ts,
            &self.join_proof,
        ) {
            return Err(CollabProtocolError::InvalidSignature {
                context: "join_request_proof",
            });
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Point-to-Point Epoch Key Wrapping (ECDH + HKDF-SHA256 + AES-256-GCM + Ed25519)
// ---------------------------------------------------------------------------

/// One epoch symmetric key entry carried inside a `WrappedRoomKeys` payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpochKeyEntry {
    pub epoch: u64,
    /// Base64url-encoded 32-byte `room_key[epoch]`.
    pub key_b64u: String,
}

impl EpochKeyEntry {
    pub fn from_bytes(epoch: u64, key: &[u8; 32]) -> Self {
        Self {
            epoch,
            key_b64u: b64u_encode(key),
        }
    }

    pub fn key_bytes(&self) -> CollabProtocolResult<[u8; 32]> {
        Ok(b64u_decode_array::<32>(&self.key_b64u, "epoch_key")?)
    }
}

/// One active member record carried inside a signed `WrappedRoomKeys` snapshot (P1-R04)
/// so new or cross-epoch joiners immediately learn current verified members & roles.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberSnapshotEntry {
    pub device_id: String,
    pub principal_id: String,
    pub x25519_pub: String,
    pub display_name: String,
    pub role: crate::events::MemberRole,
    pub joined_epoch: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mounted_agents: Vec<crate::events::MountedAgentInfo>,
}

/// Decrypted contents of a point-to-point `KeyEnvelope`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WrappedRoomKeys {
    pub room_id: String,
    pub current_epoch: u64,
    pub keys: Vec<EpochKeyEntry>,
    /// Optional updated 32-byte routing key (e.g. rotated on rekey).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routing_key_b64u: Option<String>,
    /// Strictly monotonic routing generation preventing stale envelopes from rolling back routing_key (P0-R06).
    #[serde(default)]
    pub routing_generation: u64,
    /// Authoritative snapshot of currently active members signed by the sender inside the KeyEnvelope (P1-R04).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub members_snapshot: Vec<MemberSnapshotEntry>,
}

/// Encrypted and signed point-to-point key envelope delivering `room_key[epoch]`
/// to a specific member via ECDH(sender_x25519, recipient_x25519).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyEnvelope {
    pub room_id: String,
    pub epoch: u64,
    pub sender_device_id: String,
    pub sender_x25519: String,
    pub recipient_device_id: String,
    pub nonce: String,
    pub ciphertext: String,
    pub sig: String,
}

/// Derive the 32-byte point-to-point key-wrapping key via HKDF-SHA256.
pub fn derive_key_wrap_key(
    shared_secret: &[u8; 32],
    room_id: &str,
    epoch: u64,
    nonce: &[u8; 12],
) -> CollabProtocolResult<[u8; 32]> {
    ensure_contributory_shared_secret(shared_secret)?;
    let mut salt = Vec::with_capacity(room_id.len() + 24);
    salt.extend_from_slice(room_id.as_bytes());
    salt.push(b':');
    salt.extend_from_slice(&epoch.to_be_bytes());
    salt.extend_from_slice(nonce);

    let hk = Hkdf::<Sha256>::new(Some(&salt), shared_secret);
    let mut okm = [0u8; 32];
    hk.expand(HKDF_KEY_WRAP_INFO, &mut okm)
        .map_err(|_| CollabProtocolError::KeyDerivationFailed)?;
    Ok(okm)
}

fn key_envelope_aad(
    room_id: &str,
    epoch: u64,
    sender_device_id: &str,
    recipient_device_id: &str,
) -> Vec<u8> {
    let mut w = CanonicalWriter::new("flint-collab-keywrap-v2");
    w.write_str(room_id);
    w.write_u64(epoch);
    w.write_str(sender_device_id);
    w.write_str(recipient_device_id);
    w.finish()
}

/// Compute deterministic SHA-256 base64url digest of a `KeyEnvelope` for delivery-bound ACKs (P1-R03).
pub fn key_envelope_digest(envelope: &KeyEnvelope) -> String {
    let bytes = canonical_key_envelope_signing_bytes(
        &envelope.room_id,
        envelope.epoch,
        &envelope.sender_device_id,
        &envelope.sender_x25519,
        &envelope.recipient_device_id,
        &envelope.nonce,
        &envelope.ciphertext,
    );
    let mut hasher = Sha256::new();
    hasher.update(b"flint-collab-keyenv-digest-v2\n");
    hasher.update(&bytes);
    hasher.update(envelope.sig.as_bytes());
    let digest: [u8; 32] = hasher.finalize().into();
    b64u_encode(&digest)
}

/// Canonical signing bytes for an end-to-end signed `KeyEnvelopeAck` (P1-R03).
pub fn canonical_key_envelope_ack_bytes(
    room_id: &str,
    recipient_device_id: &str,
    epoch: u64,
    envelope_digest: &str,
    acked_epochs: &[u64],
) -> Vec<u8> {
    let mut w = CanonicalWriter::new("flint-collab-key-ack-v2");
    w.write_str(room_id);
    w.write_str(recipient_device_id);
    w.write_u64(epoch);
    w.write_str(envelope_digest);
    w.write_u32(acked_epochs.len() as u32);
    for &ep in acked_epochs {
        w.write_u64(ep);
    }
    w.finish()
}

/// Sign a delivery-bound `KeyEnvelopeAck` with the recipient's Ed25519 identity key (P1-R03).
pub fn sign_key_envelope_ack(
    recipient: &IdentityKeyPair,
    room_id: &str,
    epoch: u64,
    envelope_digest: &str,
    acked_epochs: &[u64],
) -> String {
    let msg = canonical_key_envelope_ack_bytes(
        room_id,
        &recipient.device_id(),
        epoch,
        envelope_digest,
        acked_epochs,
    );
    recipient.sign_b64u(&msg)
}

/// Strictly verify a delivery-bound `KeyEnvelopeAck` signature from `recipient_device_id` (P1-R03).
pub fn verify_key_envelope_ack(
    recipient_device_id: &str,
    room_id: &str,
    epoch: u64,
    envelope_digest: &str,
    acked_epochs: &[u64],
    sig_b64u: &str,
) -> CollabProtocolResult<()> {
    let msg = canonical_key_envelope_ack_bytes(
        room_id,
        recipient_device_id,
        epoch,
        envelope_digest,
        acked_epochs,
    );
    verify_ed25519_strict(recipient_device_id, &msg, sig_b64u, "key_envelope_ack")
}

/// Canonical signing bytes for Relay `RotateRoomAuthTag` administrative authorization (P0-R08).
pub fn canonical_room_auth_rotation_bytes(
    room_id: &str,
    rotation_seq: u64,
    current_auth_tag: &str,
    new_auth_tag: &str,
    revoked_device_ids: &[String],
) -> Vec<u8> {
    let mut w = CanonicalWriter::new("flint-collab-rotate-v2");
    w.write_str(room_id);
    w.write_u64(rotation_seq);
    w.write_str(current_auth_tag);
    w.write_str(new_auth_tag);
    w.write_str_list(revoked_device_ids);
    w.finish()
}

/// Sign a `RotateRoomAuthTag` administrative authorization frame with the room owner's Ed25519 key (P0-R08).
pub fn sign_room_auth_rotation(
    owner: &IdentityKeyPair,
    room_id: &str,
    rotation_seq: u64,
    current_auth_tag: &str,
    new_auth_tag: &str,
    revoked_device_ids: &[String],
) -> String {
    let msg = canonical_room_auth_rotation_bytes(
        room_id,
        rotation_seq,
        current_auth_tag,
        new_auth_tag,
        revoked_device_ids,
    );
    owner.sign_b64u(&msg)
}

/// Verify a `RotateRoomAuthTag` administrative signature against the cryptographic room owner (P0-R08).
pub fn verify_room_auth_rotation(
    owner_device_id: &str,
    room_id: &str,
    rotation_seq: u64,
    current_auth_tag: &str,
    new_auth_tag: &str,
    revoked_device_ids: &[String],
    sig_b64u: &str,
) -> CollabProtocolResult<()> {
    let msg = canonical_room_auth_rotation_bytes(
        room_id,
        rotation_seq,
        current_auth_tag,
        new_auth_tag,
        revoked_device_ids,
    );
    verify_ed25519_strict(owner_device_id, &msg, sig_b64u, "room_auth_rotation")
}

/// Canonical length-prefixed bytes signed by sender for `KeyEnvelope`.
pub fn canonical_key_envelope_signing_bytes(
    room_id: &str,
    epoch: u64,
    sender_device_id: &str,
    sender_x25519: &str,
    recipient_device_id: &str,
    nonce: &str,
    ciphertext: &str,
) -> Vec<u8> {
    let mut w = CanonicalWriter::new("flint-collab-keyenv-v2");
    w.write_str(room_id);
    w.write_u64(epoch);
    w.write_str(sender_device_id);
    w.write_str(sender_x25519);
    w.write_str(recipient_device_id);
    w.write_str(nonce);
    w.write_str(ciphertext);
    w.finish()
}

/// Encrypt and sign a `WrappedRoomKeys` bundle for a specific recipient using an explicit nonce.
pub fn seal_key_envelope_with_nonce(
    sender: &IdentityKeyPair,
    recipient_device_id: &str,
    recipient_x25519_b64u: &str,
    payload: &WrappedRoomKeys,
    nonce: &[u8; 12],
) -> CollabProtocolResult<KeyEnvelope> {
    validate_room_id(&payload.room_id)?;
    validate_device_id(recipient_device_id)?;
    let shared = sender.x25519_diffie_hellman_b64u(recipient_x25519_b64u)?;
    ensure_contributory_shared_secret(&shared)?;
    let wrap_key = derive_key_wrap_key(&shared, &payload.room_id, payload.current_epoch, nonce)?;
    let cipher =
        Aes256Gcm::new_from_slice(&wrap_key).map_err(|_| CollabProtocolError::EncryptionFailed)?;

    let sender_device_id = sender.device_id();
    let sender_x25519 = sender.x25519_public_b64u();
    let aad = key_envelope_aad(
        &payload.room_id,
        payload.current_epoch,
        &sender_device_id,
        recipient_device_id,
    );
    let plaintext = serde_json::to_vec(payload)?;
    let ciphertext_bytes = cipher
        .encrypt(
            Nonce::from_slice(nonce),
            Payload {
                msg: &plaintext,
                aad: &aad,
            },
        )
        .map_err(|_| CollabProtocolError::EncryptionFailed)?;

    let nonce_b64u = b64u_encode(nonce);
    let ciphertext_b64u = b64u_encode(&ciphertext_bytes);
    let signing_bytes = canonical_key_envelope_signing_bytes(
        &payload.room_id,
        payload.current_epoch,
        &sender_device_id,
        &sender_x25519,
        recipient_device_id,
        &nonce_b64u,
        &ciphertext_b64u,
    );
    let sig = sender.sign_b64u(&signing_bytes);

    Ok(KeyEnvelope {
        room_id: payload.room_id.clone(),
        epoch: payload.current_epoch,
        sender_device_id,
        sender_x25519,
        recipient_device_id: recipient_device_id.to_string(),
        nonce: nonce_b64u,
        ciphertext: ciphertext_b64u,
        sig,
    })
}

/// Encrypt and sign a `WrappedRoomKeys` bundle for a specific recipient with a random nonce.
pub fn seal_key_envelope(
    sender: &IdentityKeyPair,
    recipient_device_id: &str,
    recipient_x25519_b64u: &str,
    payload: &WrappedRoomKeys,
) -> CollabProtocolResult<KeyEnvelope> {
    let nonce = random_bytes::<12>();
    seal_key_envelope_with_nonce(
        sender,
        recipient_device_id,
        recipient_x25519_b64u,
        payload,
        &nonce,
    )
}

/// Verify Ed25519 signature strictly and decrypt a `KeyEnvelope` as the recipient.
pub fn open_key_envelope(
    recipient: &IdentityKeyPair,
    envelope: &KeyEnvelope,
    expected_sender_device_id: Option<&str>,
) -> CollabProtocolResult<WrappedRoomKeys> {
    validate_room_id(&envelope.room_id)?;
    if envelope.recipient_device_id != recipient.device_id() {
        return Err(CollabProtocolError::DecryptionFailed);
    }
    if let Some(expected_sender) = expected_sender_device_id {
        if envelope.sender_device_id != expected_sender {
            return Err(CollabProtocolError::InvalidSignature {
                context: "key_envelope_sender_mismatch",
            });
        }
    }
    let signing_bytes = canonical_key_envelope_signing_bytes(
        &envelope.room_id,
        envelope.epoch,
        &envelope.sender_device_id,
        &envelope.sender_x25519,
        &envelope.recipient_device_id,
        &envelope.nonce,
        &envelope.ciphertext,
    );
    verify_ed25519_strict(
        &envelope.sender_device_id,
        &signing_bytes,
        &envelope.sig,
        "key_envelope",
    )?;

    let nonce = b64u_decode_array::<12>(&envelope.nonce, "key_envelope_nonce")?;
    let ciphertext = b64u_decode(&envelope.ciphertext)?;
    let shared = recipient.x25519_diffie_hellman_b64u(&envelope.sender_x25519)?;
    ensure_contributory_shared_secret(&shared)?;
    let wrap_key = derive_key_wrap_key(&shared, &envelope.room_id, envelope.epoch, &nonce)?;
    let cipher =
        Aes256Gcm::new_from_slice(&wrap_key).map_err(|_| CollabProtocolError::DecryptionFailed)?;
    let aad = key_envelope_aad(
        &envelope.room_id,
        envelope.epoch,
        &envelope.sender_device_id,
        &envelope.recipient_device_id,
    );
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &ciphertext,
                aad: &aad,
            },
        )
        .map_err(|_| CollabProtocolError::DecryptionFailed)?;

    let wrapped: WrappedRoomKeys = serde_json::from_slice(&plaintext)?;
    if wrapped.room_id != envelope.room_id {
        return Err(CollabProtocolError::RoomMismatch {
            expected: envelope.room_id.clone(),
            actual: wrapped.room_id,
        });
    }
    if wrapped.current_epoch != envelope.epoch {
        return Err(CollabProtocolError::EpochMismatch {
            expected: envelope.epoch,
            actual: wrapped.current_epoch,
        });
    }
    if let Some(ref rk) = wrapped.routing_key_b64u {
        let _ = b64u_decode_array::<32>(rk, "wrapped_routing_key")?;
    }
    Ok(wrapped)
}

// ---------------------------------------------------------------------------
// Signed & Encrypted Room Event Envelope (RFC §5.2)
// ---------------------------------------------------------------------------

/// Outer encrypted & signed room event envelope transmitted over `flint-relay-server`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedRoomEnvelope {
    pub t: String,
    pub room_id: String,
    pub epoch: u64,
    pub event_id: String,
    pub sender_device_id: String,
    pub sender_seq: u64,
    pub hlc: String,
    #[serde(default)]
    pub prev_heads: Vec<String>,
    pub nonce: String,
    pub ciphertext: String,
    pub sig: String,
}

/// Canonical length-prefixed AEAD AAD binding for `SignedRoomEnvelope`.
pub fn canonical_envelope_aad(
    room_id: &str,
    epoch: u64,
    event_id: &str,
    sender_device_id: &str,
    sender_seq: u64,
) -> Vec<u8> {
    let mut w = CanonicalWriter::new(ENVELOPE_AAD_DOMAIN);
    w.write_str(room_id);
    w.write_u64(epoch);
    w.write_str(event_id);
    w.write_str(sender_device_id);
    w.write_u64(sender_seq);
    w.finish()
}

/// Canonical length-prefixed signing bytes covering the envelope header, `prev_heads`,
/// `nonce`, and `ciphertext` (P2-01).
#[allow(clippy::too_many_arguments)]
pub fn canonical_envelope_signing_bytes(
    t: &str,
    room_id: &str,
    epoch: u64,
    event_id: &str,
    sender_device_id: &str,
    sender_seq: u64,
    hlc: &str,
    prev_heads: &[String],
    nonce: &str,
    ciphertext: &str,
) -> Vec<u8> {
    let mut w = CanonicalWriter::new("flint-collab-env-sig-v2");
    w.write_str(t);
    w.write_str(room_id);
    w.write_u64(epoch);
    w.write_str(event_id);
    w.write_str(sender_device_id);
    w.write_u64(sender_seq);
    w.write_str(hlc);
    w.write_str_list(prev_heads);
    w.write_str(nonce);
    w.write_str(ciphertext);
    w.finish()
}

/// Encrypt and sign a JSON payload into a `SignedRoomEnvelope` using an explicit 12-byte nonce.
#[allow(clippy::too_many_arguments)]
pub fn seal_room_event_with_nonce<T: Serialize>(
    sender: &IdentityKeyPair,
    room_key: &[u8; 32],
    room_id: &str,
    epoch: u64,
    event_id: &str,
    sender_seq: u64,
    hlc: &str,
    prev_heads: Vec<String>,
    payload: &T,
    nonce: &[u8; 12],
) -> CollabProtocolResult<SignedRoomEnvelope> {
    validate_room_id(room_id)?;
    validate_prev_heads(&prev_heads)?;
    let sender_device_id = sender.device_id();
    let plaintext = serde_json::to_vec(payload)?;
    let aad = canonical_envelope_aad(room_id, epoch, event_id, &sender_device_id, sender_seq);

    let cipher =
        Aes256Gcm::new_from_slice(room_key).map_err(|_| CollabProtocolError::EncryptionFailed)?;
    let ct = cipher
        .encrypt(
            Nonce::from_slice(nonce),
            Payload {
                msg: &plaintext,
                aad: &aad,
            },
        )
        .map_err(|_| CollabProtocolError::EncryptionFailed)?;

    let nonce_b64u = b64u_encode(nonce);
    let ciphertext_b64u = b64u_encode(&ct);
    let signing_bytes = canonical_envelope_signing_bytes(
        COLLAB_EVENT_TAG,
        room_id,
        epoch,
        event_id,
        &sender_device_id,
        sender_seq,
        hlc,
        &prev_heads,
        &nonce_b64u,
        &ciphertext_b64u,
    );
    let sig = sender.sign_b64u(&signing_bytes);

    Ok(SignedRoomEnvelope {
        t: COLLAB_EVENT_TAG.to_string(),
        room_id: room_id.to_string(),
        epoch,
        event_id: event_id.to_string(),
        sender_device_id,
        sender_seq,
        hlc: hlc.to_string(),
        prev_heads,
        nonce: nonce_b64u,
        ciphertext: ciphertext_b64u,
        sig,
    })
}

/// Encrypt and sign a JSON payload into a `SignedRoomEnvelope` with a fresh random 12-byte nonce.
#[allow(clippy::too_many_arguments)]
pub fn seal_room_event<T: Serialize>(
    sender: &IdentityKeyPair,
    room_key: &[u8; 32],
    room_id: &str,
    epoch: u64,
    event_id: &str,
    sender_seq: u64,
    hlc: &str,
    prev_heads: Vec<String>,
    payload: &T,
) -> CollabProtocolResult<SignedRoomEnvelope> {
    let nonce = random_bytes::<12>();
    seal_room_event_with_nonce(
        sender,
        room_key,
        room_id,
        epoch,
        event_id,
        sender_seq,
        hlc,
        prev_heads,
        payload,
        &nonce,
    )
}

/// Verify the envelope tag, event_id, HLC, prev_heads bounds, and strict Ed25519 signature BEFORE decrypting.
pub fn verify_envelope_signature(envelope: &SignedRoomEnvelope) -> CollabProtocolResult<()> {
    if envelope.t != COLLAB_EVENT_TAG {
        return Err(CollabProtocolError::UnexpectedTag {
            expected: COLLAB_EVENT_TAG,
            actual: envelope.t.clone(),
        });
    }
    validate_room_id(&envelope.room_id)?;
    if envelope.event_id.is_empty()
        || envelope.event_id.len() > 128
        || !envelope
            .event_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err(CollabProtocolError::InvalidSignature {
            context: "event_id_format",
        });
    }
    if crate::hlc::HlcTimestamp::parse(&envelope.hlc).is_err() {
        return Err(CollabProtocolError::InvalidSignature {
            context: "hlc_format",
        });
    }
    validate_prev_heads(&envelope.prev_heads)?;
    let signing_bytes = canonical_envelope_signing_bytes(
        &envelope.t,
        &envelope.room_id,
        envelope.epoch,
        &envelope.event_id,
        &envelope.sender_device_id,
        envelope.sender_seq,
        &envelope.hlc,
        &envelope.prev_heads,
        &envelope.nonce,
        &envelope.ciphertext,
    );
    verify_ed25519_strict(
        &envelope.sender_device_id,
        &signing_bytes,
        &envelope.sig,
        "signed_room_envelope",
    )
}

/// Verify signature strictly first, then decrypt and deserialize the JSON payload.
pub fn open_room_event<T: DeserializeOwned>(
    room_key: &[u8; 32],
    envelope: &SignedRoomEnvelope,
) -> CollabProtocolResult<T> {
    verify_envelope_signature(envelope)?;
    let nonce = b64u_decode_array::<12>(&envelope.nonce, "envelope_nonce")?;
    let ct = b64u_decode(&envelope.ciphertext)?;
    let aad = canonical_envelope_aad(
        &envelope.room_id,
        envelope.epoch,
        &envelope.event_id,
        &envelope.sender_device_id,
        envelope.sender_seq,
    );
    let cipher =
        Aes256Gcm::new_from_slice(room_key).map_err(|_| CollabProtocolError::DecryptionFailed)?;
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &ct,
                aad: &aad,
            },
        )
        .map_err(|_| CollabProtocolError::DecryptionFailed)?;
    Ok(serde_json::from_slice(&plaintext)?)
}

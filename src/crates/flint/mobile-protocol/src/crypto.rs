use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use chrono::Utc;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hkdf::Hkdf;
use rand::{rngs::OsRng, RngCore};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::Sha256;
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret as X25519StaticSecret};

use crate::{
    encoding::{b64u_decode, b64u_decode_array, b64u_encode, hex_decode_array, hex_encode},
    error::ProtocolError,
    frames::{EncryptedEnvelope, RelayRole},
};

/// HKDF info string for deriving the 32-byte AES-256-GCM session key.
pub const SESSION_KEY_INFO: &[u8] = b"flint-mobile-v1/session-key";

/// Maximum allowed clock skew for handshake timestamps (`|now - ts| <= 300s`).
pub const TIMESTAMP_WINDOW_SECS: u64 = 300;

/// Generate `N` cryptographically secure random bytes.
pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut buf = [0u8; N];
    OsRng.fill_bytes(&mut buf);
    buf
}

/// Generate `N` cryptographically secure random bytes encoded as Base64url (no padding).
pub fn random_b64u<const N: usize>() -> String {
    b64u_encode(&random_bytes::<N>())
}

/// Generate a 32-byte random pairing token encoded as 64 lowercase hex characters.
pub fn random_pair_token_hex() -> String {
    hex_encode(&random_bytes::<32>())
}

/// Return current Unix timestamp in seconds.
pub fn now_unix_secs() -> i64 {
    Utc::now().timestamp()
}

/// Validate that `|now_unix_secs - ts| <= TIMESTAMP_WINDOW_SECS` (5 minutes).
pub fn verify_timestamp_window(ts: i64, now: i64) -> Result<(), ProtocolError> {
    let skew = now.abs_diff(ts);
    if skew <= TIMESTAMP_WINDOW_SECS {
        Ok(())
    } else {
        Err(ProtocolError::ClockSkew {
            ts,
            now,
            max_skew: TIMESTAMP_WINDOW_SECS,
        })
    }
}

/// Serializable seed representation for persisting an `IdentityKeyPair` safely on disk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdentityKeySeeds {
    pub ed25519_seed_hex: String,
    pub x25519_seed_hex: String,
}

/// Long-term device identity keypair combining Ed25519 (signing/deviceId) and X25519 (key exchange).
#[derive(Clone)]
pub struct IdentityKeyPair {
    ed25519: SigningKey,
    x25519: X25519StaticSecret,
}

impl std::fmt::Debug for IdentityKeyPair {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IdentityKeyPair")
            .field("device_id", &self.device_id())
            .field("x25519_pub", &self.x25519_public_b64u())
            .finish()
    }
}

impl IdentityKeyPair {
    /// Generate a fresh random Ed25519 + X25519 identity keypair.
    pub fn generate() -> Self {
        let ed25519 = SigningKey::generate(&mut OsRng);
        let x25519 = X25519StaticSecret::random_from_rng(OsRng);
        Self { ed25519, x25519 }
    }

    /// Construct an identity keypair deterministically from raw 32-byte seeds.
    pub fn from_seeds(ed25519_seed: [u8; 32], x25519_seed: [u8; 32]) -> Self {
        let ed25519 = SigningKey::from_bytes(&ed25519_seed);
        let x25519 = X25519StaticSecret::from(x25519_seed);
        Self { ed25519, x25519 }
    }

    /// Construct an identity keypair from 64-char hex-encoded 32-byte seeds.
    pub fn from_seed_hex(
        ed25519_seed_hex: &str,
        x25519_seed_hex: &str,
    ) -> Result<Self, ProtocolError> {
        let ed_seed = hex_decode_array::<32>(ed25519_seed_hex, "ed25519_seed")?;
        let x_seed = hex_decode_array::<32>(x25519_seed_hex, "x25519_seed")?;
        Ok(Self::from_seeds(ed_seed, x_seed))
    }

    /// Construct an identity keypair from Base64url-encoded 32-byte seeds.
    pub fn from_seed_b64u(
        ed25519_seed_b64u: &str,
        x25519_seed_b64u: &str,
    ) -> Result<Self, ProtocolError> {
        let ed_seed = b64u_decode_array::<32>(ed25519_seed_b64u, "ed25519_seed")?;
        let x_seed = b64u_decode_array::<32>(x25519_seed_b64u, "x25519_seed")?;
        Ok(Self::from_seeds(ed_seed, x_seed))
    }

    /// Construct an identity keypair from serialized hex seeds.
    pub fn from_serialized_seeds(seeds: &IdentityKeySeeds) -> Result<Self, ProtocolError> {
        Self::from_seed_hex(&seeds.ed25519_seed_hex, &seeds.x25519_seed_hex)
    }

    /// Export raw seeds in serializable hex form.
    pub fn to_serialized_seeds(&self) -> IdentityKeySeeds {
        IdentityKeySeeds {
            ed25519_seed_hex: hex_encode(&self.ed25519_seed()),
            x25519_seed_hex: hex_encode(&self.x25519_seed()),
        }
    }

    /// Raw 32-byte Ed25519 secret seed.
    pub fn ed25519_seed(&self) -> [u8; 32] {
        self.ed25519.to_bytes()
    }

    /// Raw 32-byte X25519 secret scalar bytes.
    pub fn x25519_seed(&self) -> [u8; 32] {
        self.x25519.to_bytes()
    }

    /// Raw 32-byte Ed25519 public key.
    pub fn ed25519_public_bytes(&self) -> [u8; 32] {
        self.ed25519.verifying_key().to_bytes()
    }

    /// Raw 32-byte X25519 public key.
    pub fn x25519_public_bytes(&self) -> [u8; 32] {
        X25519PublicKey::from(&self.x25519).to_bytes()
    }

    /// Base64url-encoded Ed25519 public key (43 chars).
    pub fn ed25519_public_b64u(&self) -> String {
        b64u_encode(&self.ed25519_public_bytes())
    }

    /// Base64url-encoded X25519 public key (43 chars).
    pub fn x25519_public_b64u(&self) -> String {
        b64u_encode(&self.x25519_public_bytes())
    }

    /// Canonical device identifier: `b64u(ed25519_public_key_32B)`.
    pub fn device_id(&self) -> String {
        self.ed25519_public_b64u()
    }

    /// Sign arbitrary bytes with the Ed25519 private key.
    pub fn sign(&self, message: &[u8]) -> [u8; 64] {
        self.ed25519.sign(message).to_bytes()
    }

    /// Sign arbitrary bytes and encode the 64-byte Ed25519 signature as Base64url.
    pub fn sign_b64u(&self, message: &[u8]) -> String {
        b64u_encode(&self.sign(message))
    }

    /// Compute the 32-byte X25519 shared secret with a remote X25519 public key.
    pub fn x25519_diffie_hellman(&self, peer_public: &[u8; 32]) -> [u8; 32] {
        let peer_pub = X25519PublicKey::from(*peer_public);
        self.x25519.diffie_hellman(&peer_pub).to_bytes()
    }

    /// Compute the 32-byte X25519 shared secret with a Base64url-encoded remote X25519 public key.
    pub fn x25519_diffie_hellman_b64u(
        &self,
        peer_public_b64u: &str,
    ) -> Result<[u8; 32], ProtocolError> {
        let peer_bytes = b64u_decode_array::<32>(peer_public_b64u, "peer_x25519_public")?;
        Ok(self.x25519_diffie_hellman(&peer_bytes))
    }
}

/// Ephemeral X25519 keypair used during session resume (`auth_hello` / `auth_ok`).
#[derive(Clone)]
pub struct EphemeralX25519KeyPair {
    secret: X25519StaticSecret,
}

impl std::fmt::Debug for EphemeralX25519KeyPair {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EphemeralX25519KeyPair")
            .field("public", &self.public_b64u())
            .finish()
    }
}

impl EphemeralX25519KeyPair {
    /// Generate a fresh random ephemeral X25519 keypair.
    pub fn generate() -> Self {
        Self {
            secret: X25519StaticSecret::random_from_rng(OsRng),
        }
    }

    /// Construct from explicit 32-byte secret bytes (primarily for deterministic testing).
    pub fn from_bytes(secret_bytes: [u8; 32]) -> Self {
        Self {
            secret: X25519StaticSecret::from(secret_bytes),
        }
    }

    /// Raw 32-byte public key.
    pub fn public_bytes(&self) -> [u8; 32] {
        X25519PublicKey::from(&self.secret).to_bytes()
    }

    /// Base64url-encoded 32-byte public key.
    pub fn public_b64u(&self) -> String {
        b64u_encode(&self.public_bytes())
    }

    /// Compute 32-byte X25519 shared secret with a peer's raw public key.
    pub fn diffie_hellman(&self, peer_public: &[u8; 32]) -> [u8; 32] {
        let peer_pub = X25519PublicKey::from(*peer_public);
        self.secret.diffie_hellman(&peer_pub).to_bytes()
    }

    /// Compute 32-byte X25519 shared secret with a peer's Base64url-encoded public key.
    pub fn diffie_hellman_b64u(&self, peer_public_b64u: &str) -> Result<[u8; 32], ProtocolError> {
        let peer_bytes = b64u_decode_array::<32>(peer_public_b64u, "peer_ephemeral_x25519_public")?;
        Ok(self.diffie_hellman(&peer_bytes))
    }
}

/// Validate a device ID (`b64u(ed25519_public_key_32B)`) and return the raw 32-byte public key.
pub fn validate_device_id(device_id: &str) -> Result<[u8; 32], ProtocolError> {
    let bytes = b64u_decode_array::<32>(device_id, "device_id")?;
    VerifyingKey::from_bytes(&bytes)
        .map_err(|err| ProtocolError::InvalidPublicKey(err.to_string()))?;
    Ok(bytes)
}

/// Verify an Ed25519 signature using raw 32-byte public key and 64-byte signature.
pub fn verify_ed25519(
    public_key: &[u8; 32],
    message: &[u8],
    signature: &[u8; 64],
) -> Result<(), ProtocolError> {
    let vk = VerifyingKey::from_bytes(public_key)
        .map_err(|err| ProtocolError::InvalidPublicKey(err.to_string()))?;
    let sig = Signature::from_bytes(signature);
    vk.verify(message, &sig)
        .map_err(|_| ProtocolError::InvalidSignature)
}

/// Verify an Ed25519 signature using Base64url-encoded `device_id` and `signature_b64u`.
pub fn verify_ed25519_b64u(
    device_id_b64u: &str,
    message: &[u8],
    signature_b64u: &str,
) -> Result<(), ProtocolError> {
    let pk = b64u_decode_array::<32>(device_id_b64u, "ed25519_public_key")?;
    let sig = b64u_decode_array::<64>(signature_b64u, "ed25519_signature")?;
    verify_ed25519(&pk, message, &sig)
}

// ---------------------------------------------------------------------------
// Canonical Signature Payloads (Section 2.3)
// ---------------------------------------------------------------------------

/// 1. Canonical payload for `relay_auth`.
pub fn canonical_relay_auth_message(
    role: RelayRole,
    device_id: &str,
    challenge_b64u: &str,
) -> String {
    format!(
        "flint-relay-v1\n{}\n{device_id}\n{challenge_b64u}",
        role.as_str()
    )
}

/// Sign a `relay_auth` challenge and return the Base64url Ed25519 signature.
pub fn sign_relay_auth(
    identity: &IdentityKeyPair,
    role: RelayRole,
    challenge_b64u: &str,
) -> String {
    let msg = canonical_relay_auth_message(role, &identity.device_id(), challenge_b64u);
    identity.sign_b64u(msg.as_bytes())
}

/// Verify a `relay_auth` signature using `device_id` (`b64u(ed25519_pub)`).
pub fn verify_relay_auth(
    role: RelayRole,
    device_id: &str,
    challenge_b64u: &str,
    signature_b64u: &str,
) -> Result<(), ProtocolError> {
    let msg = canonical_relay_auth_message(role, device_id, challenge_b64u);
    verify_ed25519_b64u(device_id, msg.as_bytes(), signature_b64u)
}

/// 2. Canonical payload for `pair_init` (signed by client Ed25519 key).
pub fn canonical_pair_init_message(
    host_id: &str,
    client_id: &str,
    client_x25519_b64u: &str,
    pair_token_hex: &str,
    ts_unix_secs: i64,
) -> String {
    format!(
        "flint-pair-v1\n{host_id}\n{client_id}\n{client_x25519_b64u}\n{pair_token_hex}\n{ts_unix_secs}"
    )
}

/// Sign a `pair_init` canonical payload with the client's identity keypair.
pub fn sign_pair_init(
    client_identity: &IdentityKeyPair,
    host_id: &str,
    pair_token_hex: &str,
    ts_unix_secs: i64,
) -> String {
    let msg = canonical_pair_init_message(
        host_id,
        &client_identity.device_id(),
        &client_identity.x25519_public_b64u(),
        pair_token_hex,
        ts_unix_secs,
    );
    client_identity.sign_b64u(msg.as_bytes())
}

/// Verify a `pair_init` signature using `client_id`.
pub fn verify_pair_init_signature(
    host_id: &str,
    client_id: &str,
    client_x25519_b64u: &str,
    pair_token_hex: &str,
    ts_unix_secs: i64,
    signature_b64u: &str,
) -> Result<(), ProtocolError> {
    let msg = canonical_pair_init_message(
        host_id,
        client_id,
        client_x25519_b64u,
        pair_token_hex,
        ts_unix_secs,
    );
    verify_ed25519_b64u(client_id, msg.as_bytes(), signature_b64u)
}

/// 3. Canonical payload for `pair_ok` (signed by host Ed25519 key).
pub fn canonical_pair_ok_message(
    host_id: &str,
    client_id: &str,
    host_x25519_b64u: &str,
    session_salt_b64u: &str,
    ts_unix_secs: i64,
) -> String {
    format!(
        "flint-pair-ok-v1\n{host_id}\n{client_id}\n{host_x25519_b64u}\n{session_salt_b64u}\n{ts_unix_secs}"
    )
}

/// Sign a `pair_ok` canonical payload with the host's identity keypair.
pub fn sign_pair_ok(
    host_identity: &IdentityKeyPair,
    client_id: &str,
    session_salt_b64u: &str,
    ts_unix_secs: i64,
) -> String {
    let msg = canonical_pair_ok_message(
        &host_identity.device_id(),
        client_id,
        &host_identity.x25519_public_b64u(),
        session_salt_b64u,
        ts_unix_secs,
    );
    host_identity.sign_b64u(msg.as_bytes())
}

/// Verify a `pair_ok` signature using `host_id`.
pub fn verify_pair_ok_signature(
    host_id: &str,
    client_id: &str,
    host_x25519_b64u: &str,
    session_salt_b64u: &str,
    ts_unix_secs: i64,
    signature_b64u: &str,
) -> Result<(), ProtocolError> {
    let msg = canonical_pair_ok_message(
        host_id,
        client_id,
        host_x25519_b64u,
        session_salt_b64u,
        ts_unix_secs,
    );
    verify_ed25519_b64u(host_id, msg.as_bytes(), signature_b64u)
}

/// 4. Canonical payload for `auth_hello` (signed by client Ed25519 key).
pub fn canonical_auth_hello_message(
    host_id: &str,
    client_id: &str,
    client_ephemeral_x25519_b64u: &str,
    client_nonce_b64u: &str,
    ts_unix_secs: i64,
) -> String {
    format!(
        "flint-auth-hello-v1\n{host_id}\n{client_id}\n{client_ephemeral_x25519_b64u}\n{client_nonce_b64u}\n{ts_unix_secs}"
    )
}

/// Sign an `auth_hello` canonical payload with the client's identity keypair.
pub fn sign_auth_hello(
    client_identity: &IdentityKeyPair,
    host_id: &str,
    client_ephemeral_x25519_b64u: &str,
    client_nonce_b64u: &str,
    ts_unix_secs: i64,
) -> String {
    let msg = canonical_auth_hello_message(
        host_id,
        &client_identity.device_id(),
        client_ephemeral_x25519_b64u,
        client_nonce_b64u,
        ts_unix_secs,
    );
    client_identity.sign_b64u(msg.as_bytes())
}

/// Verify an `auth_hello` signature using `client_id`.
pub fn verify_auth_hello_signature(
    host_id: &str,
    client_id: &str,
    client_ephemeral_x25519_b64u: &str,
    client_nonce_b64u: &str,
    ts_unix_secs: i64,
    signature_b64u: &str,
) -> Result<(), ProtocolError> {
    let msg = canonical_auth_hello_message(
        host_id,
        client_id,
        client_ephemeral_x25519_b64u,
        client_nonce_b64u,
        ts_unix_secs,
    );
    verify_ed25519_b64u(client_id, msg.as_bytes(), signature_b64u)
}

/// 5. Canonical payload for `auth_ok` (signed by host Ed25519 key).
pub fn canonical_auth_ok_message(
    host_id: &str,
    client_id: &str,
    host_ephemeral_x25519_b64u: &str,
    client_nonce_b64u: &str,
    session_salt_b64u: &str,
    ts_unix_secs: i64,
) -> String {
    format!(
        "flint-auth-ok-v1\n{host_id}\n{client_id}\n{host_ephemeral_x25519_b64u}\n{client_nonce_b64u}\n{session_salt_b64u}\n{ts_unix_secs}"
    )
}

/// Sign an `auth_ok` canonical payload with the host's identity keypair.
pub fn sign_auth_ok(
    host_identity: &IdentityKeyPair,
    client_id: &str,
    host_ephemeral_x25519_b64u: &str,
    client_nonce_b64u: &str,
    session_salt_b64u: &str,
    ts_unix_secs: i64,
) -> String {
    let msg = canonical_auth_ok_message(
        &host_identity.device_id(),
        client_id,
        host_ephemeral_x25519_b64u,
        client_nonce_b64u,
        session_salt_b64u,
        ts_unix_secs,
    );
    host_identity.sign_b64u(msg.as_bytes())
}

/// Verify an `auth_ok` signature using `host_id`.
#[allow(clippy::too_many_arguments)]
pub fn verify_auth_ok_signature(
    host_id: &str,
    client_id: &str,
    host_ephemeral_x25519_b64u: &str,
    client_nonce_b64u: &str,
    session_salt_b64u: &str,
    ts_unix_secs: i64,
    signature_b64u: &str,
) -> Result<(), ProtocolError> {
    let msg = canonical_auth_ok_message(
        host_id,
        client_id,
        host_ephemeral_x25519_b64u,
        client_nonce_b64u,
        session_salt_b64u,
        ts_unix_secs,
    );
    verify_ed25519_b64u(host_id, msg.as_bytes(), signature_b64u)
}

// ---------------------------------------------------------------------------
// HKDF-SHA256 Session Key Derivation & AES-256-GCM Encryption
// ---------------------------------------------------------------------------

/// Derive a 32-byte AES-256-GCM session key using HKDF-SHA256 with `SESSION_KEY_INFO`.
pub fn derive_session_key(
    shared_secret: &[u8; 32],
    salt: &[u8; 32],
) -> Result<[u8; 32], ProtocolError> {
    let hk = Hkdf::<Sha256>::new(Some(salt), shared_secret);
    let mut okm = [0u8; 32];
    hk.expand(SESSION_KEY_INFO, &mut okm)
        .map_err(|_| ProtocolError::KeyDerivationFailed)?;
    Ok(okm)
}

/// Derive a 32-byte session key from raw `shared_secret` and a Base64url-encoded 32-byte `salt`.
pub fn derive_session_key_b64u_salt(
    shared_secret: &[u8; 32],
    salt_b64u: &str,
) -> Result<[u8; 32], ProtocolError> {
    let salt = b64u_decode_array::<32>(salt_b64u, "session_salt")?;
    derive_session_key(shared_secret, &salt)
}

/// Encrypt plaintext with AES-256-GCM using an explicit 12-byte nonce and empty AAD (`b""`).
///
/// Returns `ciphertext || tag_16B`.
pub fn seal_with_nonce(
    key: &[u8; 32],
    nonce: &[u8; 12],
    plaintext: &[u8],
) -> Result<Vec<u8>, ProtocolError> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| ProtocolError::EncryptionFailed)?;
    cipher
        .encrypt(
            Nonce::from_slice(nonce),
            Payload {
                msg: plaintext,
                aad: b"",
            },
        )
        .map_err(|_| ProtocolError::EncryptionFailed)
}

/// Decrypt `ciphertext || tag_16B` with AES-256-GCM using empty AAD (`b""`).
pub fn open(
    key: &[u8; 32],
    nonce: &[u8; 12],
    ciphertext_and_tag: &[u8],
) -> Result<Vec<u8>, ProtocolError> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| ProtocolError::DecryptionFailed)?;
    cipher
        .decrypt(
            Nonce::from_slice(nonce),
            Payload {
                msg: ciphertext_and_tag,
                aad: b"",
            },
        )
        .map_err(|_| ProtocolError::DecryptionFailed)
}

/// Encrypt plaintext into an `EncryptedEnvelope` using an explicit 12-byte nonce.
pub fn seal_envelope_with_nonce(
    key: &[u8; 32],
    nonce: &[u8; 12],
    plaintext: &[u8],
) -> Result<EncryptedEnvelope, ProtocolError> {
    let sealed = seal_with_nonce(key, nonce, plaintext)?;
    Ok(EncryptedEnvelope::new(
        b64u_encode(nonce),
        b64u_encode(&sealed),
    ))
}

/// Encrypt plaintext into an `EncryptedEnvelope` with a fresh random 12-byte nonce.
pub fn seal_envelope(key: &[u8; 32], plaintext: &[u8]) -> Result<EncryptedEnvelope, ProtocolError> {
    let nonce = random_bytes::<12>();
    seal_envelope_with_nonce(key, &nonce, plaintext)
}

/// Decrypt an `EncryptedEnvelope` into plaintext bytes.
pub fn open_envelope(
    key: &[u8; 32],
    envelope: &EncryptedEnvelope,
) -> Result<Vec<u8>, ProtocolError> {
    if envelope.t != EncryptedEnvelope::TAG {
        return Err(ProtocolError::UnexpectedFrameTag {
            expected: EncryptedEnvelope::TAG,
            actual: envelope.t.clone(),
        });
    }
    let nonce = b64u_decode_array::<12>(&envelope.n, "aead_nonce")?;
    let ciphertext = b64u_decode(&envelope.c)?;
    open(key, &nonce, &ciphertext)
}

/// Ergonomic wrapper around an active 32-byte AES-256-GCM session key.
#[derive(Clone)]
pub struct SessionCipher {
    key: [u8; 32],
}

impl std::fmt::Debug for SessionCipher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionCipher")
            .field("key", &"<redacted>")
            .finish()
    }
}

impl SessionCipher {
    /// Create a session cipher directly from a 32-byte AES-256-GCM key.
    pub fn new(key: [u8; 32]) -> Self {
        Self { key }
    }

    /// Derive a session cipher from an X25519 shared secret and 32-byte salt.
    pub fn from_shared_secret(
        shared_secret: &[u8; 32],
        salt: &[u8; 32],
    ) -> Result<Self, ProtocolError> {
        Ok(Self {
            key: derive_session_key(shared_secret, salt)?,
        })
    }

    /// Derive a session cipher from an X25519 shared secret and Base64url-encoded 32-byte salt.
    pub fn from_shared_secret_b64u_salt(
        shared_secret: &[u8; 32],
        salt_b64u: &str,
    ) -> Result<Self, ProtocolError> {
        Ok(Self {
            key: derive_session_key_b64u_salt(shared_secret, salt_b64u)?,
        })
    }

    /// Raw 32-byte AES-256-GCM session key.
    pub fn key_bytes(&self) -> &[u8; 32] {
        &self.key
    }

    /// Encrypt raw bytes into an `EncryptedEnvelope`.
    pub fn seal_bytes(&self, plaintext: &[u8]) -> Result<EncryptedEnvelope, ProtocolError> {
        seal_envelope(&self.key, plaintext)
    }

    /// Encrypt raw bytes with an explicit nonce (for deterministic tests).
    pub fn seal_bytes_with_nonce(
        &self,
        nonce: &[u8; 12],
        plaintext: &[u8],
    ) -> Result<EncryptedEnvelope, ProtocolError> {
        seal_envelope_with_nonce(&self.key, nonce, plaintext)
    }

    /// Decrypt an `EncryptedEnvelope` into raw bytes.
    pub fn open_bytes(&self, envelope: &EncryptedEnvelope) -> Result<Vec<u8>, ProtocolError> {
        open_envelope(&self.key, envelope)
    }

    /// Encrypt a UTF-8 string into an `EncryptedEnvelope`.
    pub fn seal_str(&self, plaintext: &str) -> Result<EncryptedEnvelope, ProtocolError> {
        self.seal_bytes(plaintext.as_bytes())
    }

    /// Decrypt an `EncryptedEnvelope` into a UTF-8 string.
    pub fn open_str(&self, envelope: &EncryptedEnvelope) -> Result<String, ProtocolError> {
        let bytes = self.open_bytes(envelope)?;
        Ok(String::from_utf8(bytes)?)
    }

    /// Serialize `value` as compact JSON and encrypt it into an `EncryptedEnvelope`.
    pub fn seal_json<T: Serialize>(&self, value: &T) -> Result<EncryptedEnvelope, ProtocolError> {
        let json = serde_json::to_vec(value)?;
        self.seal_bytes(&json)
    }

    /// Decrypt an `EncryptedEnvelope` and deserialize its JSON payload into `T`.
    pub fn open_json<T: DeserializeOwned>(
        &self,
        envelope: &EncryptedEnvelope,
    ) -> Result<T, ProtocolError> {
        let bytes = self.open_bytes(envelope)?;
        Ok(serde_json::from_slice(&bytes)?)
    }
}

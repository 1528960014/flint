//! Encrypted logout-only outbox. No user id, key agreement secret or login
//! deserializer is stored here. A record can only address the logout endpoint.
use super::{
    lock_file, session_store_directory, state_lock, AccountClient, AccountSession, LoadedSession,
    LogoutOutcome, RevocationUnconfirmed, DEVICE_TOKEN_LIFETIME,
};
use crate::remote_connect::{account, encryption};
use crate::remote_persistence::{write_private_bytes, MachineBinding};
use anyhow::{anyhow, Context, Result};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::{io::Read, path::PathBuf, time::Duration};

const LIMIT: usize = 2 * 1024 * 1024;
const DELIVERY_BUDGET: Duration = Duration::from_secs(15);

#[derive(Clone, Serialize, Deserialize)]
struct Intent {
    relay: String,
    token: String,
    expires_at: i64,
}

impl Intent {
    fn matches(&self, relay: &str, token: &str) -> bool {
        self.token == token
            && (self.relay == relay
                || openbitfun_product_domains::account::same_relay_deployment(&self.relay, relay))
    }
}

fn path() -> Result<PathBuf> {
    Ok(session_store_directory()?.join("pending_revocations.enc"))
}

fn key(create: bool) -> Result<[u8; 32]> {
    let path = session_store_directory()?.join("pending_revocations.key");
    let secret: [u8; 32] = match std::fs::read(&path) {
        Ok(bytes) => bytes
            .try_into()
            .map_err(|_| anyhow!("Invalid revocation outbox key"))?,
        Err(e) if create && e.kind() == std::io::ErrorKind::NotFound => {
            let mut secret = [0u8; 32];
            rand::rngs::OsRng.fill_bytes(&mut secret);
            write_private_bytes(&path, &secret)?;
            secret
        }
        Err(e) => return Err(e.into()),
    };
    let machine = MachineBinding::current();
    let context = serde_json::to_vec(&(machine.hostname, machine.username, machine.os))?;
    let mut key = [0u8; 32];
    hkdf::Hkdf::<sha2::Sha256>::new(Some(&context), &secret)
        .expand(b"remote-connect/revoke-only/v1", &mut key)
        .map_err(|_| anyhow!("Cannot derive revocation outbox key"))?;
    Ok(key)
}

fn read() -> Result<Vec<Intent>> {
    let file = match std::fs::File::open(path()?) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let mut bytes = Vec::new();
    file.take(LIMIT as u64 + 1).read_to_end(&mut bytes)?;
    anyhow::ensure!(
        (12..=LIMIT).contains(&bytes.len()),
        "Invalid revocation outbox size"
    );
    let (nonce, ciphertext) = bytes.split_at(12);
    let plain = encryption::decrypt(&key(false)?, ciphertext, nonce.try_into()?)?;
    Ok(serde_json::from_slice(&plain)?)
}

// All changes to the outbox use the same interprocess lock as session rotation.
pub(super) fn is_pending(saved: &LoadedSession) -> Result<bool> {
    Ok(read()?
        .iter()
        .any(|intent| intent.matches(&saved.relay_url, &saved.token)))
}

fn save(intents: &[Intent]) -> Result<()> {
    let path = path()?;
    if intents.is_empty() {
        return match std::fs::remove_file(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            other => Ok(other?),
        };
    }
    let plain = serde_json::to_vec(intents)?;
    anyhow::ensure!(plain.len() <= LIMIT - 28, "Revocation outbox is full");
    let (ciphertext, nonce) = encryption::encrypt(&key(true)?, &plain)?;
    let mut packed = nonce.to_vec();
    packed.extend_from_slice(&ciphertext);
    write_private_bytes(&path, &packed)
}

/// Called under state_lock, before unlinking the recoverable credential.
pub(super) fn stage(
    saved: Option<&LoadedSession>,
    active: Option<&(AccountSession, String)>,
) -> Result<()> {
    let now = chrono::Utc::now().timestamp();
    let mut intents = read()?;
    intents.retain(|entry| entry.expires_at > now);
    let mut add = |relay: &str, token: &str, expires_at: i64| {
        if expires_at <= now {
            return;
        }
        if let Some(entry) = intents.iter_mut().find(|entry| entry.matches(relay, token)) {
            entry.expires_at = entry.expires_at.max(expires_at);
        } else {
            intents.push(Intent {
                relay: relay.into(),
                token: token.into(),
                expires_at,
            });
        }
    };
    if let Some(saved) = saved {
        add(&saved.relay_url, &saved.token, now + DEVICE_TOKEN_LIFETIME);
        for prior in &saved.superseded_tokens {
            add(&saved.relay_url, &prior.token, prior.expires_at);
        }
    }
    if let Some((session, relay)) = active {
        add(relay, &session.token, now + DEVICE_TOKEN_LIFETIME);
    }
    save(&intents)
}

pub(super) async fn retry() -> Result<LogoutOutcome> {
    if !path()?.try_exists()? {
        return Ok(LogoutOutcome::NoCredential);
    }
    let delivering = lock_file("revocation_delivery.lock")?;
    fs2::FileExt::try_lock_exclusive(&delivering).map_err(|_| RevocationUnconfirmed)?;
    let intents = {
        let _guard = state_lock()?;
        let mut intents = read()?;
        // Repair a crash between staging the intents and unlinking the session.
        // Never remove a new sign-in with a different token.
        if let Some(saved) = super::load_stored_session()? {
            if intents
                .iter()
                .any(|entry| entry.matches(&saved.relay_url, &saved.token))
            {
                std::fs::remove_file(super::session_file_path()?)?;
            }
        }
        let before = intents.len();
        intents.retain(|entry| entry.expires_at > chrono::Utc::now().timestamp());
        if intents.len() != before {
            save(&intents)?;
        }
        intents
    };
    if intents.is_empty() {
        return Ok(LogoutOutcome::NoCredential);
    }
    let client = AccountClient::new();
    let deadline = tokio::time::Instant::now() + DELIVERY_BUDGET;
    let mut confirmed = true;
    for entry in intents {
        if account::persisted_relay_requires_migration(&entry.relay) {
            confirmed = false;
            continue;
        }
        match tokio::time::timeout_at(deadline, client.revoke_bearer(&entry.relay, &entry.token))
            .await
        {
            Ok(Ok(())) => {
                let _guard = state_lock()?;
                let mut queue = read()?;
                queue.retain(|item| !item.matches(&entry.relay, &entry.token));
                save(&queue)
                    .context("Acknowledged Relay revocation could not be removed from outbox")?;
            }
            Ok(Err(_)) => confirmed = false,
            Err(_) => {
                confirmed = false;
                break;
            }
        }
    }
    if confirmed {
        Ok(LogoutOutcome::Revoked)
    } else {
        Err(RevocationUnconfirmed.into())
    }
}

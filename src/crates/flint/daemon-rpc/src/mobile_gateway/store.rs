//! Persistent state & trust store for `mobile_gateway`.
//!
//! Stored under `<data_dir>/mobile_gateway/`:
//! - `identity.json` (`IdentityKeySeeds`)
//! - `config.json` (`MobileGatewayConfig`)
//! - `trusted_devices.json` (`Vec<TrustedDeviceRecord>`)

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use flint_mobile_protocol::{now_unix_secs, IdentityKeyPair, IdentityKeySeeds};
use serde::{Deserialize, Serialize};

use crate::config::atomic_write_json;

pub const DEFAULT_LAN_PORT: u16 = 18790;

/// Persisted configuration for the Flint Mobile Gateway.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileGatewayConfig {
    /// Disabled by default so tests and unused desktop installs never bind ports.
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_lan_port", alias = "lan_port")]
    pub lan_port: u16,
    #[serde(default, alias = "relay_url")]
    pub relay_url: Option<String>,
    #[serde(default, alias = "host_name")]
    pub host_name: Option<String>,
}

fn default_lan_port() -> u16 {
    DEFAULT_LAN_PORT
}

impl Default for MobileGatewayConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            lan_port: DEFAULT_LAN_PORT,
            relay_url: None,
            host_name: None,
        }
    }
}

/// Persisted trusted mobile device record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustedDeviceRecord {
    pub client_id: String,
    pub client_name: String,
    pub client_x25519: String,
    pub paired_at: i64,
    pub last_seen_at: i64,
}

#[derive(Debug, Clone)]
pub(crate) struct PendingPairToken {
    pub expires_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PairTokenValidationError {
    Invalid,
    Expired,
}

/// Thread-safe persistence & pairing-token store rooted at `<data_dir>/mobile_gateway/`.
pub(crate) struct MobileGatewayStore {
    root_dir: PathBuf,
    identity: IdentityKeyPair,
    config: RwLock<MobileGatewayConfig>,
    trusted: RwLock<HashMap<String, TrustedDeviceRecord>>,
    pending_tokens: RwLock<HashMap<String, PendingPairToken>>,
}

impl MobileGatewayStore {
    /// Open or initialize the store inside `<user_data_dir>/mobile_gateway/`.
    pub(crate) fn open(user_data_dir: impl AsRef<Path>) -> Self {
        let root_dir = user_data_dir.as_ref().join("mobile_gateway");
        let _ = std::fs::create_dir_all(&root_dir);

        let identity = load_or_create_identity(&root_dir.join("identity.json"));
        let config = load_config(&root_dir.join("config.json"));
        let trusted_vec = load_trusted_devices(&root_dir.join("trusted_devices.json"));
        let trusted = trusted_vec
            .into_iter()
            .map(|dev| (dev.client_id.clone(), dev))
            .collect();

        Self {
            root_dir,
            identity,
            config: RwLock::new(config),
            trusted: RwLock::new(trusted),
            pending_tokens: RwLock::new(HashMap::new()),
        }
    }

    pub(crate) fn identity(&self) -> &IdentityKeyPair {
        &self.identity
    }

    pub(crate) fn config(&self) -> MobileGatewayConfig {
        self.config
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    pub(crate) fn resolved_host_name(&self) -> String {
        let cfg = self.config();
        if let Some(name) = cfg
            .host_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return name.to_string();
        }
        default_host_name()
    }

    pub(crate) fn update_config(
        &self,
        updater: impl FnOnce(&mut MobileGatewayConfig),
    ) -> Result<MobileGatewayConfig, String> {
        let updated = {
            let mut guard = self.config.write().unwrap_or_else(|p| p.into_inner());
            updater(&mut guard);
            guard.clone()
        };
        let path = self.root_dir.join("config.json");
        write_json(&path, &updated)?;
        Ok(updated)
    }

    pub(crate) fn register_pair_token(&self, token: String, expires_at: i64) {
        let now = now_unix_secs();
        let mut guard = self
            .pending_tokens
            .write()
            .unwrap_or_else(|p| p.into_inner());
        guard.retain(|_, entry| entry.expires_at > now);
        guard.insert(token, PendingPairToken { expires_at });
    }

    /// Validate and consume a one-time pairing token.
    pub(crate) fn consume_pair_token(
        &self,
        token: &str,
        now: i64,
    ) -> Result<(), PairTokenValidationError> {
        let mut guard = self
            .pending_tokens
            .write()
            .unwrap_or_else(|p| p.into_inner());
        let Some(entry) = guard.remove(token) else {
            return Err(PairTokenValidationError::Invalid);
        };
        if entry.expires_at < now {
            return Err(PairTokenValidationError::Expired);
        }
        Ok(())
    }

    pub(crate) fn upsert_trusted_device(
        &self,
        client_id: String,
        client_name: String,
        client_x25519: String,
        now: i64,
    ) -> Result<TrustedDeviceRecord, String> {
        let (record, snapshot) = {
            let mut guard = self.trusted.write().unwrap_or_else(|p| p.into_inner());
            let record = match guard.get_mut(&client_id) {
                Some(existing) => {
                    existing.client_name = client_name;
                    existing.client_x25519 = client_x25519;
                    existing.last_seen_at = now;
                    existing.clone()
                }
                None => {
                    let rec = TrustedDeviceRecord {
                        client_id: client_id.clone(),
                        client_name,
                        client_x25519,
                        paired_at: now,
                        last_seen_at: now,
                    };
                    guard.insert(client_id, rec.clone());
                    rec
                }
            };
            let mut list: Vec<TrustedDeviceRecord> = guard.values().cloned().collect();
            list.sort_by(|a, b| b.paired_at.cmp(&a.paired_at));
            (record, list)
        };
        let path = self.root_dir.join("trusted_devices.json");
        write_json(&path, &snapshot)?;
        Ok(record)
    }

    pub(crate) fn touch_trusted_device(
        &self,
        client_id: &str,
        now: i64,
    ) -> Option<TrustedDeviceRecord> {
        let (found, snapshot) = {
            let mut guard = self.trusted.write().unwrap_or_else(|p| p.into_inner());
            let Some(rec) = guard.get_mut(client_id) else {
                return None;
            };
            rec.last_seen_at = now;
            let cloned = rec.clone();
            let mut list: Vec<TrustedDeviceRecord> = guard.values().cloned().collect();
            list.sort_by(|a, b| b.paired_at.cmp(&a.paired_at));
            (cloned, list)
        };
        let path = self.root_dir.join("trusted_devices.json");
        let _ = write_json(&path, &snapshot);
        Some(found)
    }

    pub(crate) fn is_trusted(&self, client_id: &str) -> bool {
        self.trusted
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .contains_key(client_id)
    }

    pub(crate) fn list_trusted_devices(&self) -> Vec<TrustedDeviceRecord> {
        let mut list: Vec<TrustedDeviceRecord> = self
            .trusted
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .values()
            .cloned()
            .collect();
        list.sort_by(|a, b| b.paired_at.cmp(&a.paired_at));
        list
    }

    pub(crate) fn revoke_trusted_device(&self, client_id: &str) -> Result<bool, String> {
        let (removed, snapshot) = {
            let mut guard = self.trusted.write().unwrap_or_else(|p| p.into_inner());
            let removed = guard.remove(client_id).is_some();
            let mut list: Vec<TrustedDeviceRecord> = guard.values().cloned().collect();
            list.sort_by(|a, b| b.paired_at.cmp(&a.paired_at));
            (removed, list)
        };
        if removed {
            let path = self.root_dir.join("trusted_devices.json");
            write_json(&path, &snapshot)?;
        }
        Ok(removed)
    }
}

pub(crate) fn default_host_name() -> String {
    hostname::get()
        .ok()
        .and_then(|os| os.into_string().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Flint-Host".to_string())
}

fn load_or_create_identity(path: &Path) -> IdentityKeyPair {
    if let Ok(raw) = std::fs::read_to_string(path) {
        if let Ok(seeds) = serde_json::from_str::<IdentityKeySeeds>(&raw) {
            if let Ok(kp) = IdentityKeyPair::from_serialized_seeds(&seeds) {
                return kp;
            }
        }
    }
    let kp = IdentityKeyPair::generate();
    let seeds = kp.to_serialized_seeds();
    if let Err(err) = write_json(path, &seeds) {
        log::warn!(
            "Failed to persist mobile gateway identity at {}: {err}",
            path.display()
        );
    }
    kp
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let json = serde_json::to_value(value)
        .map_err(|err| format!("Failed to serialize {}: {err}", path.display()))?;
    atomic_write_json(path, &json)
}

fn load_config(path: &Path) -> MobileGatewayConfig {
    if let Ok(raw) = std::fs::read_to_string(path) {
        if let Ok(cfg) = serde_json::from_str::<MobileGatewayConfig>(&raw) {
            return cfg;
        }
    }
    MobileGatewayConfig::default()
}

fn load_trusted_devices(path: &Path) -> Vec<TrustedDeviceRecord> {
    if let Ok(raw) = std::fs::read_to_string(path) {
        if let Ok(list) = serde_json::from_str::<Vec<TrustedDeviceRecord>>(&raw) {
            return list;
        }
    }
    Vec::new()
}

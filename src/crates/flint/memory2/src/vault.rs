//! Prompt-free encrypted credential storage backed by local application files.
//!
//! Wire-compatible with `memory-credentials.key` / `memory-credentials.json`
//! (AES-256-GCM, 12-byte random nonce prefix, base64-encoded ciphertext,
//! version 1 JSON envelope, `0600` + `O_NOFOLLOW` on Unix).

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::Read;
use std::path::{Path, PathBuf};

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use rand::RngCore;
use serde::{Deserialize, Serialize};

const KEY_BYTES: usize = 32;
const NONCE_BYTES: usize = 12;
const VAULT_VERSION: u8 = 1;

#[derive(Debug, Serialize, Deserialize)]
struct VaultFile {
    version: u8,
    #[serde(default)]
    entries: HashMap<String, String>,
}

impl Default for VaultFile {
    fn default() -> Self {
        Self {
            version: VAULT_VERSION,
            entries: HashMap::new(),
        }
    }
}

/// Encrypted key/value vault stored in the application data directory.
#[derive(Debug, Clone)]
pub(crate) struct LocalCredentialVault {
    key_path: PathBuf,
    vault_path: PathBuf,
    lock_path: PathBuf,
}

impl LocalCredentialVault {
    pub(crate) fn new(key_path: impl Into<PathBuf>, vault_path: impl Into<PathBuf>) -> Self {
        let vault_path = vault_path.into();
        let lock_path = vault_path.with_extension("lock");
        Self {
            key_path: key_path.into(),
            vault_path,
            lock_path,
        }
    }

    pub(crate) async fn get(&self, entry_name: &str) -> Result<Option<Vec<u8>>, String> {
        let _lock = self.acquire_lock().await?;
        let Some(file) = self.read_vault().await? else {
            return Ok(None);
        };
        let Some(encoded) = file.entries.get(entry_name) else {
            return Ok(None);
        };
        let key = self.read_key().await?;
        decrypt(&key, encoded).map(Some)
    }

    pub(crate) async fn set(&self, entry_name: &str, value: &[u8]) -> Result<(), String> {
        let _lock = self.acquire_lock().await?;
        let key = self.load_or_create_key().await?;
        let mut file = self.read_vault().await?.unwrap_or_default();
        file.entries
            .insert(entry_name.to_string(), encrypt(&key, value)?);
        self.write_vault(&file).await
    }

    pub(crate) async fn remove(&self, entry_name: &str) -> Result<(), String> {
        let _lock = self.acquire_lock().await?;
        let Some(mut file) = self.read_vault().await? else {
            return Ok(());
        };
        if file.entries.remove(entry_name).is_none() {
            return Ok(());
        }
        if file.entries.is_empty() {
            match tokio::fs::remove_file(&self.vault_path).await {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(error) => Err(format!(
                    "remove local credential vault {}: {error}",
                    self.vault_path.display()
                )),
            }
        } else {
            self.write_vault(&file).await
        }
    }

    async fn acquire_lock(&self) -> Result<VaultLock, String> {
        if let Some(parent) = self.lock_path.parent() {
            tokio::fs::create_dir_all(parent).await.map_err(|error| {
                format!(
                    "create local credential vault directory {}: {error}",
                    parent.display()
                )
            })?;
        }
        let path = self.lock_path.clone();
        tokio::task::spawn_blocking(move || {
            let mut options = OpenOptions::new();
            options.create(true).truncate(false).read(true).write(true);
            configure_private_open(&mut options);
            let file = options.open(&path).map_err(|error| {
                format!("open local credential vault lock {}: {error}", path.display())
            })?;
            fs2::FileExt::lock_exclusive(&file).map_err(|error| {
                format!(
                    "acquire local credential vault lock {}: {error}",
                    path.display()
                )
            })?;
            restrict_file_permissions(&path)?;
            Ok(VaultLock { file, path })
        })
        .await
        .map_err(|error| format!("join local credential vault lock task: {error}"))?
    }

    async fn read_key_opt(&self) -> Result<Option<[u8; KEY_BYTES]>, String> {
        let Some(bytes) = read_private_file(&self.key_path).await? else {
            return Ok(None);
        };
        let key: [u8; KEY_BYTES] = bytes.try_into().map_err(|bytes: Vec<u8>| {
            format!(
                "invalid local credential key length at {}: expected {KEY_BYTES}, got {}",
                self.key_path.display(),
                bytes.len()
            )
        })?;
        Ok(Some(key))
    }

    async fn read_key(&self) -> Result<[u8; KEY_BYTES], String> {
        self.read_key_opt().await?.ok_or_else(|| {
            format!(
                "read local credential key {}: key file is missing",
                self.key_path.display()
            )
        })
    }

    async fn load_or_create_key(&self) -> Result<[u8; KEY_BYTES], String> {
        if let Some(key) = self.read_key_opt().await? {
            return Ok(key);
        }
        if let Some(parent) = self.key_path.parent() {
            tokio::fs::create_dir_all(parent).await.map_err(|error| {
                format!(
                    "create local credential key directory {}: {error}",
                    parent.display()
                )
            })?;
        }
        let mut key = [0u8; KEY_BYTES];
        rand::rngs::OsRng.fill_bytes(&mut key);
        let path = self.key_path.clone();
        let key_for_write = key;
        tokio::task::spawn_blocking(move || {
            let mut options = OpenOptions::new();
            options.create_new(true).write(true);
            configure_private_open(&mut options);
            match options.open(&path) {
                Ok(mut file) => {
                    use std::io::Write;
                    file.write_all(&key_for_write).map_err(|error| {
                        format!("write local credential key {}: {error}", path.display())
                    })?;
                    file.sync_all().map_err(|error| {
                        format!("sync local credential key {}: {error}", path.display())
                    })?;
                    restrict_file_permissions(&path)?;
                    Ok(key_for_write)
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    let mut read_options = OpenOptions::new();
                    read_options.read(true);
                    configure_private_open(&mut read_options);
                    let mut file = read_options.open(&path).map_err(|error| {
                        format!(
                            "open concurrently-created credential key {}: {error}",
                            path.display()
                        )
                    })?;
                    let mut bytes = Vec::new();
                    file.read_to_end(&mut bytes).map_err(|error| {
                        format!(
                            "read concurrently-created credential key {}: {error}",
                            path.display()
                        )
                    })?;
                    bytes.try_into().map_err(|bytes: Vec<u8>| {
                        format!(
                            "invalid local credential key length at {}: expected {KEY_BYTES}, got {}",
                            path.display(),
                            bytes.len()
                        )
                    })
                }
                Err(error) => Err(format!(
                    "create local credential key {}: {error}",
                    path.display()
                )),
            }
        })
        .await
        .map_err(|error| format!("join local credential key creation task: {error}"))?
    }

    async fn read_vault(&self) -> Result<Option<VaultFile>, String> {
        let Some(bytes) = read_private_file(&self.vault_path).await? else {
            return Ok(None);
        };
        let file: VaultFile = serde_json::from_slice(&bytes).map_err(|error| {
            format!(
                "parse local credential vault {}: {error}",
                self.vault_path.display()
            )
        })?;
        if file.version != VAULT_VERSION {
            return Err(format!(
                "unsupported local credential vault version {} at {}",
                file.version,
                self.vault_path.display()
            ));
        }
        Ok(Some(file))
    }

    async fn write_vault(&self, file: &VaultFile) -> Result<(), String> {
        use tokio::io::AsyncWriteExt;

        if let Some(parent) = self.vault_path.parent() {
            tokio::fs::create_dir_all(parent).await.map_err(|error| {
                format!(
                    "create local credential vault directory {}: {error}",
                    parent.display()
                )
            })?;
        }
        let bytes = serde_json::to_vec_pretty(file)
            .map_err(|error| format!("serialize local credential vault: {error}"))?;
        let mut suffix = [0u8; 8];
        rand::rngs::OsRng.fill_bytes(&mut suffix);
        let tmp = self
            .vault_path
            .with_extension(format!("tmp-{}", u64::from_le_bytes(suffix)));
        let mut options = tokio::fs::OpenOptions::new();
        options.create_new(true).write(true);
        configure_private_tokio_open(&mut options);
        let mut output = options.open(&tmp).await.map_err(|error| {
            format!(
                "create local credential vault temp file {}: {error}",
                tmp.display()
            )
        })?;
        if let Err(error) = async {
            output.write_all(&bytes).await?;
            output.sync_all().await?;
            drop(output);
            tokio::fs::rename(&tmp, &self.vault_path).await
        }
        .await
        {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(format!(
                "commit local credential vault {}: {error}",
                self.vault_path.display()
            ));
        }
        restrict_file_permissions(&self.vault_path)
    }
}

struct VaultLock {
    file: File,
    path: PathBuf,
}

impl Drop for VaultLock {
    fn drop(&mut self) {
        if let Err(error) = fs2::FileExt::unlock(&self.file) {
            log::warn!(
                "release local credential vault lock {} failed: {error}",
                self.path.display()
            );
        }
    }
}

fn encrypt(key: &[u8; KEY_BYTES], plaintext: &[u8]) -> Result<String, String> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|error| format!("cipher init: {error}"))?;
    let mut nonce = [0u8; NONCE_BYTES];
    rand::rngs::OsRng.fill_bytes(&mut nonce);
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce), plaintext)
        .map_err(|error| format!("encrypt local credential: {error}"))?;
    let mut blob = Vec::with_capacity(NONCE_BYTES + ciphertext.len());
    blob.extend_from_slice(&nonce);
    blob.extend_from_slice(&ciphertext);
    Ok(B64.encode(blob))
}

fn decrypt(key: &[u8; KEY_BYTES], encoded: &str) -> Result<Vec<u8>, String> {
    let blob = B64
        .decode(encoded)
        .map_err(|error| format!("decode local credential entry: {error}"))?;
    if blob.len() <= NONCE_BYTES {
        return Err("local credential entry is too short".to_string());
    }
    let (nonce, ciphertext) = blob.split_at(NONCE_BYTES);
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|error| format!("cipher init: {error}"))?;
    cipher
        .decrypt(Nonce::from_slice(nonce), ciphertext)
        .map_err(|error| format!("decrypt local credential: {error}"))
}

#[cfg(unix)]
fn configure_private_open(options: &mut OpenOptions) {
    use std::os::unix::fs::OpenOptionsExt;
    options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
}

#[cfg(not(unix))]
fn configure_private_open(_options: &mut OpenOptions) {}

#[cfg(unix)]
fn configure_private_tokio_open(options: &mut tokio::fs::OpenOptions) {
    options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
}

#[cfg(not(unix))]
fn configure_private_tokio_open(_options: &mut tokio::fs::OpenOptions) {}

#[cfg(unix)]
fn restrict_file_permissions(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).map_err(|error| {
        format!(
            "restrict local credential file permissions {}: {error}",
            path.display()
        )
    })
}

#[cfg(not(unix))]
fn restrict_file_permissions(_path: &Path) -> Result<(), String> {
    Ok(())
}

async fn read_private_file(path: &Path) -> Result<Option<Vec<u8>>, String> {
    use tokio::io::AsyncReadExt;

    let mut options = tokio::fs::OpenOptions::new();
    options.read(true);
    configure_private_tokio_open(&mut options);
    let mut file = match options.open(path).await {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(format!(
                "open local credential file {}: {error}",
                path.display()
            ));
        }
    };
    restrict_file_permissions(path)?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .await
        .map_err(|error| format!("read local credential file {}: {error}", path.display()))?;
    Ok(Some(bytes))
}

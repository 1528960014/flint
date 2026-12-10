//! Locked read/modify/write access to the legacy AES-GCM credential map.
//! Callers own the format of the authenticated plaintext.

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use anyhow::{Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex as StdMutex, Weak};
use tokio::sync::Mutex;

const NONCE_LEN: usize = 12;

#[derive(Default, Deserialize, Serialize)]
struct VaultFile {
    // Required on the wire. Only a genuinely absent file starts as an empty map.
    #[serde(deserialize_with = "deserialize_entries")]
    entries: BTreeMap<String, String>,
    #[serde(flatten)]
    extra: BTreeMap<String, serde_json::Value>,
}

// A normal map deserializer silently drops earlier ciphertexts with the same ID,
// which would let a mutation bypass their authentication and erase them.
fn deserialize_entries<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<BTreeMap<String, String>, D::Error> {
    struct Entries;
    impl<'de> serde::de::Visitor<'de> for Entries {
        type Value = BTreeMap<String, String>;

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("a map of credential IDs to encrypted strings")
        }

        fn visit_map<A: serde::de::MapAccess<'de>>(
            self,
            mut map: A,
        ) -> std::result::Result<Self::Value, A::Error> {
            let mut entries = BTreeMap::new();
            while let Some((id, blob)) = map.next_entry()? {
                if entries.insert(id, blob).is_some() {
                    return Err(serde::de::Error::custom("duplicate credential ID"));
                }
            }
            Ok(entries)
        }
    }
    deserializer.deserialize_map(Entries)
}

type Validate = fn(&[u8]) -> Result<()>;

enum Operation {
    Get,
    Set(Vec<u8>, Validate),
    Remove(Validate),
}

// Key by canonical parent + fixed vault name, not the replaceable JSON inode.
fn process_lock(path: &Path) -> Arc<Mutex<()>> {
    static LOCKS: LazyLock<StdMutex<HashMap<PathBuf, Weak<Mutex<()>>>>> =
        LazyLock::new(Default::default);
    let mut locks = LOCKS.lock().unwrap_or_else(|e| e.into_inner());
    locks.retain(|_, lock| lock.strong_count() != 0);
    if let Some(lock) = locks.get(path).and_then(Weak::upgrade) {
        return lock;
    }
    let lock = Arc::new(Mutex::new(()));
    locks.insert(path.to_owned(), Arc::downgrade(&lock));
    lock
}

fn private_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

// In particular, a dangling symlink is not an absent key or vault.
fn regular_file_exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta)
            if meta.is_file()
                && !openbitfun_services_core::bounded_fs::is_symlink_or_reparse(&meta) =>
        {
            Ok(true)
        }
        Ok(_) => anyhow::bail!("credential path is not a regular file: {}", path.display()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e).with_context(|| format!("inspect credential path {}", path.display())),
    }
}

fn read_key(path: &Path) -> Result<[u8; 32]> {
    // A corrupt or unrelated file at the key path need not be read in full.
    let mut bytes = Vec::with_capacity(33);
    fs::File::open(path)
        .context("open credential key")?
        .take(33)
        .read_to_end(&mut bytes)
        .context("read credential key")?;
    bytes
        .try_into()
        .map_err(|_| anyhow::anyhow!("invalid credential key length"))
}

fn create_key(path: &Path) -> Result<[u8; 32]> {
    let mut key = [0; 32];
    rand::rngs::OsRng.fill_bytes(&mut key);
    let mut output = private_options()
        .create_new(true)
        .open(path)
        .context("create credential key")?;
    output.write_all(&key).context("write credential key")?;
    output.sync_all().context("sync credential key")?;
    Ok(key)
}

fn commit_vault(path: &Path, vault: &VaultFile) -> Result<()> {
    let bytes = serde_json::to_vec_pretty(vault)?;
    let temp = path.with_extension(format!("{:032x}.tmp", rand::random::<u128>()));
    let mut output = private_options()
        .create_new(true)
        .open(&temp)
        .context("create temporary credential vault")?;
    let commit = (|| {
        output.write_all(&bytes)?;
        output.sync_all()?;
        drop(output);
        fs::rename(&temp, path)
    })();
    if commit.is_err() {
        let _ = fs::remove_file(&temp);
    }
    commit.context("commit credential vault")
}

fn encrypt(cipher: &Aes256Gcm, plaintext: &[u8]) -> Result<String> {
    let mut nonce = [0u8; NONCE_LEN];
    rand::rngs::OsRng.fill_bytes(&mut nonce);
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce), plaintext)
        .map_err(|_| anyhow::anyhow!("encrypt credential entry"))?;
    let mut blob = Vec::with_capacity(NONCE_LEN + ciphertext.len());
    blob.extend_from_slice(&nonce);
    blob.extend_from_slice(&ciphertext);
    Ok(B64.encode(blob))
}

fn decrypt(cipher: &Aes256Gcm, encoded: &str) -> Result<Vec<u8>> {
    let blob = B64.decode(encoded).context("decode credential entry")?;
    anyhow::ensure!(blob.len() > NONCE_LEN, "credential entry too short");
    let (nonce, ciphertext) = blob.split_at(NONCE_LEN);
    cipher
        .decrypt(Nonce::from_slice(nonce), ciphertext)
        .map_err(|_| anyhow::anyhow!("authenticate credential entry"))
}

#[derive(Clone)]
pub(crate) struct CredentialMap {
    dir: PathBuf,
    key_name: &'static str,
    vault_name: &'static str,
}

impl CredentialMap {
    pub(crate) fn new(dir: PathBuf, key_name: &'static str, vault_name: &'static str) -> Self {
        Self {
            dir,
            key_name,
            vault_name,
        }
    }

    pub(crate) async fn get(&self, id: &str) -> Result<Option<Vec<u8>>> {
        self.access(id, Operation::Get).await
    }

    pub(crate) async fn set(
        &self,
        id: &str,
        value: &[u8],
        validate: fn(&[u8]) -> Result<()>,
    ) -> Result<()> {
        // Reject bad input before creating even a key for a new vault.
        validate(value)?;
        self.access(id, Operation::Set(value.to_vec(), validate))
            .await?;
        Ok(())
    }

    pub(crate) async fn remove(&self, id: &str, validate: fn(&[u8]) -> Result<()>) -> Result<()> {
        self.access(id, Operation::Remove(validate)).await?;
        Ok(())
    }

    async fn access(&self, id: &str, operation: Operation) -> Result<Option<Vec<u8>>> {
        // Create the leaf before canonicalizing the shared lock key. On Unix
        // create_dir_all("missing/.") can fail without creating "missing".
        let dir = if self.dir.as_os_str().is_empty() {
            std::path::Path::new(".")
        } else {
            self.dir.as_path()
        };
        tokio::fs::create_dir_all(dir)
            .await
            .context("create credential directory")?;
        let dir = tokio::fs::canonicalize(dir)
            .await
            .context("resolve credential directory")?;
        let path = dir.join(self.vault_name);
        let key_path = dir.join(self.key_name);
        let guard = process_lock(&path).lock_owned().await;
        let id = id.to_owned();

        // Cancellation must not release either lock while a commit is in flight.
        tokio::task::spawn_blocking(move || {
            let _guard = guard;
            let lock_path = path.with_extension("lock");
            regular_file_exists(&lock_path)?;
            let lock = private_options()
                .read(true)
                .create(true)
                .truncate(false)
                .open(lock_path)
                .context("open credential vault lock")?;
            lock.lock().context("lock credential vault")?;

            let existing = regular_file_exists(&path)?;
            let mut vault: VaultFile = if existing {
                serde_json::from_slice(&fs::read(&path).context("read credential vault")?)
                    .context("parse credential vault")?
            } else {
                VaultFile::default()
            };
            let key = if regular_file_exists(&key_path)? {
                read_key(&key_path)?
            } else if existing {
                anyhow::bail!("credential key missing for existing vault");
            } else if matches!(operation, Operation::Set(..)) {
                create_key(&key_path)?
            } else {
                return Ok(None);
            };
            let cipher = Aes256Gcm::new((&key).into());
            let (value, validate) = match operation {
                Operation::Get => {
                    return vault
                        .entries
                        .get(&id)
                        .map(|e| decrypt(&cipher, e))
                        .transpose()
                }
                Operation::Set(bytes, validate) => (Some(bytes), validate),
                Operation::Remove(validate) => (None, validate),
            };

            // Authenticate and check the caller's plaintext format even for entries
            // being overwritten, removed, or left untouched.
            for encoded in vault.entries.values() {
                validate(&decrypt(&cipher, encoded)?)?;
            }
            if let Some(bytes) = value {
                vault.entries.insert(id, encrypt(&cipher, &bytes)?);
            } else if vault.entries.remove(&id).is_none() {
                return Ok(None);
            } else if vault.entries.is_empty() && vault.extra.is_empty() {
                fs::remove_file(&path).context("remove empty credential vault")?;
                return Ok(None);
            }
            commit_vault(&path, &vault)?;
            Ok(None)
        })
        .await
        .context("join credential vault operation")?
    }
}

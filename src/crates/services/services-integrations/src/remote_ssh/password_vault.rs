//! Encrypted file-backed storage for SSH password authentication.

use crate::credential_map::CredentialMap;
use anyhow::{Context, Result};
use std::path::PathBuf;

pub(super) struct SSHPasswordVault {
    map: CredentialMap,
}

fn validate_password(bytes: &[u8]) -> Result<()> {
    std::str::from_utf8(bytes).context("utf8 decode ssh vault password")?;
    Ok(())
}

impl SSHPasswordVault {
    pub(super) fn new(data_dir: PathBuf) -> Self {
        Self {
            map: CredentialMap::new(
                data_dir,
                ".ssh_password_vault.key",
                "ssh_password_vault.json",
            ),
        }
    }

    pub(super) async fn store(&self, connection_id: &str, password: &str) -> Result<()> {
        self.map
            .set(connection_id, password.as_bytes(), validate_password)
            .await
    }

    pub(super) async fn load(&self, connection_id: &str) -> Result<Option<String>> {
        self.map
            .get(connection_id)
            .await?
            // FromUtf8Error owns the decrypted bytes; keep only its decoding error.
            .map(|bytes| String::from_utf8(bytes).map_err(|err| err.utf8_error()))
            .transpose()
            .context("utf8 decode ssh vault password")
    }

    pub(super) async fn remove(&self, connection_id: &str) -> Result<()> {
        self.map.remove(connection_id, validate_password).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use openbitfun_services_core::process_manager::create_tokio_command;
    use std::{
        env, fs,
        path::Path,
        sync::{Arc, Barrier},
        time::Duration,
    };
    use tempfile::tempdir;
    use tokio::{runtime::Handle, task::JoinSet, time};

    // Independent old-format vectors: standard base64(nonce || ciphertext || GCM tag).
    // Key = 32 * 0x2a. Nonce = 12 * 0x01 for "päss🔑", 12 * 0x02 for [0xff].
    const KEY: [u8; 32] = [0x2a; 32];
    const LEGACY: &[u8] =
        br#"{"entries":{"old":"AQEBAQEBAQEBAQEBNGUd+y3vPkKFjzIw+ikfjKttSdsoHX9cxQ=="}}"#;
    const NON_UTF8: &[u8] = br#"{"entries":{"old":"AgICAgICAgICAgIC1NtgveSY2PlRdwk3zKFiL7M=","other":"AQEBAQEBAQEBAQEBNGUd+y3vPkKFjzIw+ikfjKttSdsoHX9cxQ=="}}"#;

    fn seed(dir: &Path, key: &[u8], body: &[u8]) -> SSHPasswordVault {
        fs::write(dir.join(".ssh_password_vault.key"), key).unwrap();
        fs::write(dir.join("ssh_password_vault.json"), body).unwrap();
        SSHPasswordVault::new(dir.to_owned())
    }

    fn assert_unchanged(dir: &Path, key: &[u8], body: &[u8]) {
        assert_eq!(fs::read(dir.join(".ssh_password_vault.key")).unwrap(), key);
        assert_eq!(fs::read(dir.join("ssh_password_vault.json")).unwrap(), body);
    }

    #[tokio::test]
    async fn reads_legacy_wire_entry() {
        let dir = tempdir().unwrap();
        let vault = seed(dir.path(), &KEY, LEGACY);
        assert_eq!(vault.load("old").await.unwrap().as_deref(), Some("päss🔑"));
        assert_eq!(vault.load("missing").await.unwrap(), None);
        assert_unchanged(dir.path(), &KEY, LEGACY);
        vault.store("new", "").await.unwrap();
        vault.remove("old").await.unwrap();
        let reopened = SSHPasswordVault::new(dir.path().to_owned());
        assert_eq!(reopened.load("new").await.unwrap().as_deref(), Some(""));
        assert_eq!(reopened.load("old").await.unwrap(), None);
    }

    async fn assert_rejected(key: &[u8], body: &[u8]) {
        let dir = tempdir().unwrap();
        let vault = seed(dir.path(), key, body);
        assert!(vault.load("old").await.is_err());
        assert_unchanged(dir.path(), key, body);
        // Mutating another ID must still validate the entire file.
        assert!(vault.store("new", "replacement").await.is_err());
        assert_unchanged(dir.path(), key, body);
        assert!(vault.remove("other").await.is_err());
        assert_unchanged(dir.path(), key, body);
        // The damaged entry must not be silently replaced or deleted, either.
        assert!(vault.store("old", "replacement").await.is_err());
        assert_unchanged(dir.path(), key, body);
        assert!(vault.remove("old").await.is_err());
        assert_unchanged(dir.path(), key, body);
    }

    #[tokio::test]
    async fn corrupt_vault_rejects_operations_without_changing_files() {
        assert_rejected(&KEY, br#"{"entries":{"old":"#).await;
        assert_rejected(&KEY, br#"{"entries":{"old":"not-base64!"}}"#).await;
    }

    #[tokio::test]
    async fn wrong_key_rejects_operations_without_changing_files() {
        assert_rejected(&[0x17; 32], LEGACY).await;
    }

    #[tokio::test]
    async fn non_utf8_password_rejects_operations_without_changing_files() {
        assert_rejected(&KEY, NON_UTF8).await;
    }

    #[tokio::test]
    async fn concurrent_instances_preserve_all_passwords() {
        const WRITERS: usize = 16;
        let dir = tempdir().unwrap();
        let start = Arc::new(Barrier::new(WRITERS));
        let mut tasks = JoinSet::new();
        for i in 0..WRITERS {
            let vault = SSHPasswordVault::new(dir.path().to_owned());
            let start = Arc::clone(&start);
            let runtime = Handle::current();
            tasks.spawn_blocking(move || {
                start.wait();
                runtime
                    .block_on(vault.store(&i.to_string(), &format!("password-{i}")))
                    .unwrap();
            });
        }
        while let Some(task) = tasks.join_next().await {
            task.unwrap();
        }
        let vault = SSHPasswordVault::new(dir.path().to_owned());
        for i in 0..WRITERS {
            assert_eq!(
                vault.load(&i.to_string()).await.unwrap(),
                Some(format!("password-{i}"))
            );
        }
    }

    #[tokio::test]
    async fn concurrent_processes_preserve_all_passwords() {
        const TEST: &str =
            "remote_ssh::password_vault::tests::concurrent_processes_preserve_all_passwords";
        const CHILD_DIR: &str = "OPENBITFUN_TEST_SSH_PASSWORD_VAULT_CHILD_DIR";
        const CHILD_ID: &str = "OPENBITFUN_TEST_SSH_PASSWORD_VAULT_CHILD_ID";
        const WRITERS: usize = 4;
        const ENTRIES: usize = 8;

        if let Some(dir) = env::var_os(CHILD_DIR) {
            let dir = PathBuf::from(dir);
            let id: usize = env::var(CHILD_ID).unwrap().parse().unwrap();
            fs::write(dir.join(format!("ready-{id}")), []).unwrap();
            // Race the initial key creation as well as subsequent read-modify-writes.
            time::timeout(Duration::from_secs(30), async {
                while !(0..WRITERS).all(|i| dir.join(format!("ready-{i}")).is_file()) {
                    time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("other writers did not start");
            let vault = SSHPasswordVault::new(dir);
            for n in 0..ENTRIES {
                vault
                    .store(&format!("{id}-{n}"), &format!("password-{id}-{n}"))
                    .await
                    .unwrap();
            }
            return;
        }

        let dir = tempdir().unwrap();
        let exe = env::current_exe().unwrap();
        let mut children = Vec::new();
        for id in 0..WRITERS {
            children.push(
                create_tokio_command(&exe)
                    .args(["--exact", TEST])
                    .env(CHILD_DIR, dir.path())
                    .env(CHILD_ID, id.to_string())
                    .kill_on_drop(true)
                    .spawn()
                    .unwrap(),
            );
        }
        time::timeout(Duration::from_secs(60), async {
            for child in &mut children {
                assert!(child.wait().await.unwrap().success());
            }
        })
        .await
        .expect("password vault writers timed out");

        let vault = SSHPasswordVault::new(dir.path().to_owned());
        for id in 0..WRITERS {
            for n in 0..ENTRIES {
                assert_eq!(
                    vault.load(&format!("{id}-{n}")).await.unwrap(),
                    Some(format!("password-{id}-{n}"))
                );
            }
        }
    }
}

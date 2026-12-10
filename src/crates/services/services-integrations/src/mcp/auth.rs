//! Remote MCP OAuth runtime support.
//!
//! This module owns the file-backed credential store and OAuth bootstrap logic.
//! `openbitfun-core` injects the product data directory and maps errors to its
//! compatibility error type.

use crate::credential_map::CredentialMap;
use crate::mcp::runtime_error::{
    extract_readable_json_error_detail, MCPAuthErrorCode, MCPAuthErrorDiagnosis,
};
use crate::mcp::server::{MCPServerConfig, MCPServerOAuthConfig};
use anyhow::{Context, Result};
use async_trait::async_trait;
use rmcp::transport::auth::OAuthState;

#[doc(hidden)]
pub mod rmcp_compat {
    pub use rmcp::transport::auth::{
        AuthError, AuthorizationManager, CredentialStore, StoredCredentials,
    };
}

use rmcp_compat::{AuthError, AuthorizationManager, CredentialStore, StoredCredentials};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tokio::net::TcpListener;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum MCPRemoteOAuthStatus {
    AwaitingBrowser,
    AwaitingCallback,
    ExchangingToken,
    Authorized,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MCPRemoteOAuthSessionSnapshot {
    pub server_id: String,
    pub status: MCPRemoteOAuthStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authorization_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redirect_uri: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl MCPRemoteOAuthSessionSnapshot {
    pub fn new(
        server_id: impl Into<String>,
        status: MCPRemoteOAuthStatus,
        authorization_url: Option<String>,
        redirect_uri: Option<String>,
        message: Option<String>,
    ) -> Self {
        Self {
            server_id: server_id.into(),
            status,
            authorization_url,
            redirect_uri,
            message,
        }
    }
}

pub struct PreparedMCPRemoteOAuthAuthorization {
    pub state: OAuthState,
    pub listener: TcpListener,
    pub authorization_url: String,
    pub redirect_uri: String,
}

const VAULT_NAME: &str = "mcp_oauth_vault.json";
const KEY_NAME: &str = ".mcp_oauth_vault.key";

fn parse_credentials(bytes: &[u8]) -> Result<StoredCredentials> {
    serde_json::from_slice(bytes).context("parse stored MCP OAuth credentials")
}

fn validate_credentials(bytes: &[u8]) -> Result<()> {
    parse_credentials(bytes).map(drop)
}

#[derive(Clone)]
pub struct MCPRemoteOAuthCredentialVault {
    map: CredentialMap,
}

impl MCPRemoteOAuthCredentialVault {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            map: CredentialMap::new(data_dir.into(), KEY_NAME, VAULT_NAME),
        }
    }

    pub async fn load(&self, server_id: &str) -> Result<Option<StoredCredentials>> {
        self.map
            .get(server_id)
            .await?
            .as_deref()
            .map(parse_credentials)
            .transpose()
    }

    pub async fn store(&self, server_id: &str, credentials: &StoredCredentials) -> Result<()> {
        self.map
            .set(
                server_id,
                &serde_json::to_vec(credentials)?,
                validate_credentials,
            )
            .await
    }

    pub async fn clear(&self, server_id: &str) -> Result<()> {
        self.map.remove(server_id, validate_credentials).await
    }
}

#[derive(Clone)]
pub struct MCPRemoteOAuthCredentialStore {
    vault: MCPRemoteOAuthCredentialVault,
    server_id: String,
}

impl MCPRemoteOAuthCredentialStore {
    pub fn new(data_dir: impl Into<PathBuf>, server_id: impl Into<String>) -> Self {
        Self {
            vault: MCPRemoteOAuthCredentialVault::new(data_dir),
            server_id: server_id.into(),
        }
    }
}

#[async_trait]
impl CredentialStore for MCPRemoteOAuthCredentialStore {
    async fn load(&self) -> Result<Option<StoredCredentials>, AuthError> {
        self.vault.load(&self.server_id)
            .await
            .map_err(|error| AuthError::InternalError(error.to_string()))
    }

    async fn save(&self, credentials: StoredCredentials) -> Result<(), AuthError> {
        self.vault.store(&self.server_id, &credentials)
            .await
            .map_err(|error| AuthError::InternalError(error.to_string()))
    }

    async fn clear(&self) -> Result<(), AuthError> {
        self.vault.clear(&self.server_id)
            .await
            .map_err(|error| AuthError::InternalError(error.to_string()))
    }
}

pub async fn has_stored_oauth_credentials(
    data_dir: impl Into<PathBuf>,
    server_id: &str,
) -> Result<bool> {
    let store = MCPRemoteOAuthCredentialStore::new(data_dir, server_id.to_string());
    let credentials = store.load().await?;
    Ok(credentials.and_then(|entry| entry.token_response).is_some())
}

pub async fn clear_stored_oauth_credentials(
    data_dir: impl Into<PathBuf>,
    server_id: &str,
) -> Result<()> {
    MCPRemoteOAuthCredentialStore::new(data_dir, server_id.to_string())
        .clear()
        .await?;
    Ok(())
}

/// Lifecycle stage during remote MCP OAuth authorization / token management.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MCPOAuthErrorStage {
    Discovery,
    Registration,
    Authorization,
    TokenExchange,
    CallbackBind,
}

/// Diagnoses raw OAuth SDK / HTTP / provider JSON errors into structured actionable guidance.
pub fn diagnose_oauth_error(
    stage: MCPOAuthErrorStage,
    server_id: &str,
    raw_error: &str,
) -> MCPAuthErrorDiagnosis {
    let lower = raw_error.to_ascii_lowercase();
    let detail = extract_readable_json_error_detail(raw_error).or_else(|| {
        let condensed = raw_error.split_whitespace().collect::<Vec<_>>().join(" ");
        if condensed.is_empty() {
            None
        } else if condensed.len() > 220 {
            Some(format!("{}...", &condensed[..220]))
        } else {
            Some(condensed)
        }
    });

    if stage == MCPOAuthErrorStage::CallbackBind
        || lower.contains("address already in use")
        || lower.contains("failed to bind oauth callback listener")
    {
        return MCPAuthErrorDiagnosis {
            code: MCPAuthErrorCode::OAuthDiscoveryFailed,
            requires_reauth: true,
            summary: format!(
                "OAuth callback listener could not start for server '{server_id}'."
            ),
            action_hint:
                "Change oauth.callbackPort in the MCP server config or stop the process already using that port."
                    .to_string(),
            required_scope: None,
            detail,
        };
    }

    let is_registration_error = stage == MCPOAuthErrorStage::Registration
        || lower.contains("registrationfailed")
        || lower.contains("registration failed")
        || lower.contains("dynamic client registration")
        || lower.contains("client_registration")
        || lower.contains("registration endpoint")
        || lower.contains("does not support dynamic");

    if is_registration_error {
        let hint = if lower.contains("redirect_uri") || lower.contains("invalid_redirect_uri") {
            "The OAuth server rejected the local callback URL. Configure oauth.callbackHost, oauth.callbackPort, or oauth.callbackPath to match an allowed redirect URI, or use a Bearer token instead."
        } else if lower.contains("client_metadata") || lower.contains("metadata_url") {
            "Verify oauth.clientMetadataUrl points to a publicly reachable HTTPS client metadata document, or switch to a static Bearer token."
        } else {
            "This MCP server may not support OAuth Dynamic Client Registration (RFC 7591). Configure oauth.clientMetadataUrl if supported, or authenticate using a Bearer token in Remote Auth."
        };
        return MCPAuthErrorDiagnosis {
            code: MCPAuthErrorCode::OAuthRegistrationFailed,
            requires_reauth: true,
            summary: format!(
                "OAuth dynamic client registration failed for server '{server_id}'."
            ),
            action_hint: hint.to_string(),
            required_scope: None,
            detail,
        };
    }

    let is_token_exchange_error = stage == MCPOAuthErrorStage::TokenExchange
        || lower.contains("tokenexchange")
        || lower.contains("token exchange")
        || lower.contains("token refresh")
        || lower.contains("invalid_grant")
        || lower.contains("invalid_client")
        || lower.contains("unauthorized_client")
        || lower.contains("invalid_scope")
        || lower.contains("access_denied")
        || lower.contains("code_verifier")
        || lower.contains("pkce");

    if is_token_exchange_error {
        let hint = if lower.contains("invalid_grant") || lower.contains("expired") {
            "The authorization code or refresh token expired or was already used. Start OAuth sign-in again and finish promptly."
        } else if lower.contains("invalid_scope") || lower.contains("insufficient_scope") {
            "One or more requested OAuth scopes were rejected. Review oauth.scopes in the MCP server config and retry sign-in."
        } else if lower.contains("access_denied") {
            "Authorization was denied by the provider or account. Retry sign-in and approve the requested permissions."
        } else if lower.contains("invalid_client") || lower.contains("unauthorized_client") {
            "The OAuth provider rejected the client registration or credentials. Re-authorize to refresh registration, or configure a manual Bearer token."
        } else if lower.contains("pkce") || lower.contains("code_verifier") || lower.contains("state")
        {
            "The OAuth callback verification (state/PKCE) did not match. Restart OAuth sign-in from the beginning."
        } else {
            "OAuth token exchange failed. Retry browser sign-in or provide a Bearer token in Remote Auth."
        };
        return MCPAuthErrorDiagnosis {
            code: MCPAuthErrorCode::OAuthTokenExchangeFailed,
            requires_reauth: true,
            summary: format!("OAuth token exchange failed for server '{server_id}'."),
            action_hint: hint.to_string(),
            required_scope: None,
            detail,
        };
    }

    let is_discovery_error = stage == MCPOAuthErrorStage::Discovery
        || lower.contains("well-known")
        || lower.contains("metadata")
        || lower.contains("discovery")
        || lower.contains("no authorization server")
        || lower.contains("404");

    if is_discovery_error {
        return MCPAuthErrorDiagnosis {
            code: MCPAuthErrorCode::OAuthDiscoveryFailed,
            requires_reauth: true,
            summary: format!(
                "OAuth discovery failed for server '{server_id}'."
            ),
            action_hint:
                "Verify the remote MCP server URL is reachable and advertises OAuth metadata (.well-known), or authenticate with a Bearer token in Remote Auth."
                    .to_string(),
            required_scope: None,
            detail,
        };
    }

    MCPAuthErrorDiagnosis {
        code: MCPAuthErrorCode::AuthorizationRequired,
        requires_reauth: true,
        summary: format!("OAuth authorization failed for server '{server_id}'."),
        action_hint:
            "Retry OAuth sign-in, verify the server URL and OAuth settings, or configure a Bearer token in Remote Auth."
                .to_string(),
        required_scope: None,
        detail,
    }
}

/// Formats a raw OAuth error into a clear, actionable message.
pub fn format_oauth_error(
    stage: MCPOAuthErrorStage,
    server_id: &str,
    raw_error: &str,
) -> String {
    diagnose_oauth_error(stage, server_id, raw_error).format_message()
}

pub async fn build_authorization_manager(
    data_dir: impl Into<PathBuf>,
    server_id: &str,
    server_url: &str,
) -> Result<(AuthorizationManager, bool)> {
    let mut manager = AuthorizationManager::new(server_url)
        .await
        .map_err(|error| {
            anyhow::anyhow!(format_oauth_error(
                MCPOAuthErrorStage::Discovery,
                server_id,
                &error.to_string()
            ))
        })?;
    manager.set_credential_store(MCPRemoteOAuthCredentialStore::new(
        data_dir,
        server_id.to_string(),
    ));
    let initialized = manager.initialize_from_store().await.map_err(|error| {
        anyhow::anyhow!(format_oauth_error(
            MCPOAuthErrorStage::TokenExchange,
            server_id,
            &error.to_string()
        ))
    })?;
    Ok((manager, initialized))
}

fn normalize_callback_host(config: &MCPServerOAuthConfig) -> String {
    config
        .callback_host
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("127.0.0.1")
        .to_string()
}

fn normalize_callback_path(config: &MCPServerOAuthConfig) -> String {
    let path = config
        .callback_path
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("/oauth/callback");

    if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{}", path)
    }
}

fn effective_oauth_config(config: &MCPServerConfig) -> MCPServerOAuthConfig {
    let mut oauth = config.oauth.clone().unwrap_or_default();
    if oauth.client_name.is_none() {
        oauth.client_name = Some(format!("OpenBitFun MCP Client ({})", config.name));
    }
    oauth
}

pub async fn prepare_remote_oauth_authorization(
    data_dir: impl Into<PathBuf>,
    config: &MCPServerConfig,
) -> Result<PreparedMCPRemoteOAuthAuthorization> {
    let data_dir = data_dir.into();
    let oauth = effective_oauth_config(config);
    let server_url = config.url.as_deref().ok_or_else(|| {
        anyhow::anyhow!(
            "Remote MCP server '{}' must have a URL for OAuth",
            config.id
        )
    })?;

    let host = normalize_callback_host(&oauth);
    let listener = TcpListener::bind((host.as_str(), oauth.callback_port.unwrap_or(0)))
        .await
        .map_err(|error| {
            anyhow::anyhow!(format_oauth_error(
                MCPOAuthErrorStage::CallbackBind,
                &config.id,
                &format!("Failed to bind OAuth callback listener: {error}")
            ))
        })?;
    let port = listener
        .local_addr()
        .with_context(|| {
            format!(
                "Failed to resolve OAuth callback listener for server '{}'",
                config.id
            )
        })?
        .port();
    let redirect_uri = format!(
        "http://{}:{}{}",
        host,
        port,
        normalize_callback_path(&oauth)
    );

    let scopes = oauth.scopes.iter().map(String::as_str).collect::<Vec<_>>();
    let mut state = OAuthState::new(server_url, None).await.map_err(|error| {
        anyhow::anyhow!(format_oauth_error(
            MCPOAuthErrorStage::Discovery,
            &config.id,
            &error.to_string()
        ))
    })?;
    if let OAuthState::Unauthorized(manager) = &mut state {
        manager.set_credential_store(MCPRemoteOAuthCredentialStore::new(
            data_dir.clone(),
            config.id.clone(),
        ));
    }

    match oauth.client_metadata_url.as_deref() {
        Some(client_metadata_url) => {
            state
                .start_authorization_with_metadata_url(
                    &scopes,
                    &redirect_uri,
                    oauth.client_name.as_deref(),
                    Some(client_metadata_url),
                )
                .await
                .map_err(|error| {
                    anyhow::anyhow!(format_oauth_error(
                        MCPOAuthErrorStage::Authorization,
                        &config.id,
                        &error.to_string()
                    ))
                })?;
        }
        None => {
            state
                .start_authorization(&scopes, &redirect_uri, oauth.client_name.as_deref())
                .await
                .map_err(|error| {
                    anyhow::anyhow!(format_oauth_error(
                        MCPOAuthErrorStage::Authorization,
                        &config.id,
                        &error.to_string()
                    ))
                })?;
        }
    }

    let authorization_url = state.get_authorization_url().await.map_err(|error| {
        anyhow::anyhow!(format_oauth_error(
            MCPOAuthErrorStage::Authorization,
            &config.id,
            &error.to_string()
        ))
    })?;

    Ok(PreparedMCPRemoteOAuthAuthorization {
        state,
        listener,
        authorization_url,
        redirect_uri,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::fs;
    use std::io::{Read, Write};
    use std::path::Path;
    use std::sync::Arc;

    // Independent legacy vectors: raw 0x55 key, 12-byte nonce followed by
    // AES-256-GCM ciphertext and tag, standard base64. Plaintexts are
    // {"client_id":"legacy"} and an authenticated but invalid {} respectively.
    const LEGACY_KEY: [u8; 32] = [0x55; 32];
    const LEGACY_ENTRY: &str =
        "AAAAAAAAAAAAAAAAEl/bXyzxJYhjB2Cr6tvrhdCH4nuUz6eWMkfuXHP/yk6DpUrcPes=";
    const INVALID_PLAINTEXT_ENTRY: &str = "AQEBAQEBAQEBAQEBlwj98YdGHz1V04zqda+JnG7V";

    fn credentials(id: &str) -> StoredCredentials {
        StoredCredentials::new(id.to_owned(), None, vec![], None)
    }

    #[tokio::test]
    async fn credential_vault_concurrent_independent_stores_keep_every_entry() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let gate = Arc::new(tokio::sync::Barrier::new(16));
        let mut writers = Vec::new();
        for i in 0..16 {
            let gate = gate.clone();
            let path = if i % 2 == 0 {
                dir.path().join(".")
            } else {
                dir.path().to_owned()
            };
            let id = format!("server-{i}");
            let store = MCPRemoteOAuthCredentialStore::new(path, &id);
            writers.push(tokio::spawn(async move {
                gate.wait().await;
                store.save(credentials(&id)).await
            }));
        }
        for writer in writers {
            writer.await??;
        }
        for i in 0..16 {
            let id = format!("server-{i}");
            let store = MCPRemoteOAuthCredentialStore::new(dir.path(), &id);
            assert_eq!(store.load().await?.unwrap().client_id, id);
        }
        Ok(())
    }

    fn file_bytes(path: &Path) -> std::io::Result<Option<Vec<u8>>> {
        match fs::read(path) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    // Check the bytes (including absence) immediately after each failed operation.
    async fn assert_vault_rejects(dir: &Path, bad_id: &str) -> Result<()> {
        let vault = MCPRemoteOAuthCredentialVault::new(dir);
        let snapshot = || -> std::io::Result<_> {
            Ok((
                file_bytes(&dir.join(KEY_NAME))?,
                file_bytes(&dir.join(VAULT_NAME))?,
            ))
        };
        let before = snapshot()?;
        assert!(vault.load(bad_id).await.is_err());
        assert_eq!(snapshot()?, before);
        for id in [bad_id, "other", "absent"] {
            assert!(vault.store(id, &credentials("replacement")).await.is_err());
            assert_eq!(snapshot()?, before);
            assert!(vault.clear(id).await.is_err());
            assert_eq!(snapshot()?, before);
        }
        Ok(())
    }

    #[tokio::test]
    async fn credential_vault_corrupt_file_or_key_is_not_rewritten() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join(VAULT_NAME);
        let key = dir.path().join(KEY_NAME);
        fs::write(&key, LEGACY_KEY)?;
        for invalid_wire in [
            "{".to_owned(),
            "{}".to_owned(),
            r#"{"entries":null}"#.to_owned(),
            r#"{"entries":[]}"#.to_owned(),
            r#"{"entries":{"bad":5}}"#.to_owned(),
            format!(r#"{{"entries":{{"bad":"broken","bad":"{LEGACY_ENTRY}"}}}}"#),
        ] {
            fs::write(&file, invalid_wire)?;
            assert_vault_rejects(dir.path(), "bad").await?;
        }

        fs::write(&file, json!({"entries": {"bad": LEGACY_ENTRY}}).to_string())?;
        fs::write(&key, [0x22; 32])?; // correct length, cannot authenticate
        assert_vault_rejects(dir.path(), "bad").await?;
        fs::write(&key, [0; 31])?;
        assert_vault_rejects(dir.path(), "bad").await?;
        fs::remove_file(&key)?;
        assert_vault_rejects(dir.path(), "bad").await?;

        // Even when the vault is absent, never ignore or replace a broken key.
        fs::remove_file(&file)?;
        fs::write(&key, [])?;
        assert_vault_rejects(dir.path(), "bad").await?;
        Ok(())
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn credential_vault_unreadable_but_replaceable_file_is_left_intact() -> Result<()> {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir()?;
        let path = dir.path().join(VAULT_NAME);
        let body = json!({"entries": {"old": LEGACY_ENTRY}}).to_string();
        fs::write(dir.path().join(KEY_NAME), LEGACY_KEY)?;
        fs::write(&path, &body)?;
        let vault = MCPRemoteOAuthCredentialVault::new(dir.path());
        // Deny reads, but permit writes/deletes: treating this as an empty map
        // would actually be able to destroy the original.
        let reader = fs::OpenOptions::new().read(true).share_mode(6).open(&path)?;
        assert!(vault.load("old").await.is_err());
        assert!(vault.store("new", &credentials("new")).await.is_err());
        assert!(vault.clear("old").await.is_err());
        drop(reader);
        assert_eq!(fs::read(path)?, body.as_bytes());
        assert_eq!(fs::read(dir.path().join(KEY_NAME))?, LEGACY_KEY);
        Ok(())
    }

    #[tokio::test]
    async fn credential_vault_non_file_paths_are_not_treated_as_absent() -> Result<()> {
        for (blocked, other) in [(KEY_NAME, VAULT_NAME), (VAULT_NAME, KEY_NAME)] {
            let dir = tempfile::tempdir()?;
            let blocked = dir.path().join(blocked);
            fs::create_dir(&blocked)?;
            let vault = MCPRemoteOAuthCredentialVault::new(dir.path());
            assert!(vault.load("id").await.is_err());
            assert!(vault.store("id", &credentials("id")).await.is_err());
            assert!(vault.clear("id").await.is_err());
            assert!(blocked.is_dir());
            assert!(file_bytes(&dir.path().join(other))?.is_none());
        }
        Ok(())
    }

    #[tokio::test]
    async fn credential_vault_reads_one_but_validates_all_before_mutation() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let vault = MCPRemoteOAuthCredentialVault::new(dir.path());
        fs::write(dir.path().join(KEY_NAME), LEGACY_KEY)?;
        for bad in [
            "not base64!",
            "AA==",
            "AAAAAAAAAAAAAAAAAAAAAA==",
            INVALID_PLAINTEXT_ENTRY,
        ] {
            fs::write(
                dir.path().join(VAULT_NAME),
                json!({"entries": {"other": LEGACY_ENTRY, "bad": bad}}).to_string(),
            )?;
            assert_eq!(vault.load("other").await?.unwrap().client_id, "legacy");
            assert!(vault.load("absent").await?.is_none());
            assert_vault_rejects(dir.path(), "bad").await?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn credential_vault_retains_legacy_ciphertext_and_unknown_fields() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join(VAULT_NAME);
        let future = json!({"version": 2, "nested": [true, null]});
        fs::write(dir.path().join(KEY_NAME), LEGACY_KEY)?;
        fs::write(
            &file,
            json!({"entries": {"old": LEGACY_ENTRY}, "future": future}).to_string(),
        )?;
        let vault = MCPRemoteOAuthCredentialVault::new(dir.path());
        assert_eq!(vault.load("old").await?.unwrap().client_id, "legacy");
        vault.store("new", &credentials("fresh")).await?;
        let wire: Value = serde_json::from_slice(&fs::read(&file)?)?;
        assert_eq!(wire["entries"]["old"], LEGACY_ENTRY);
        assert_eq!(wire["future"], future);
        vault.clear("old").await?;
        vault.clear("new").await?;
        let wire: Value = serde_json::from_slice(&fs::read(&file)?)?;
        assert_eq!(wire, json!({"entries": {}, "future": future}));
        Ok(())
    }

    const CHILD_DIR: &str = "FLINT_MCP_TEST_CREDENTIAL_WRITER_DIR";
    const WRITES_PER_CHILD: usize = 6;

    #[tokio::test]
    #[ignore = "launched by credential_vault_concurrent_processes_keep_every_entry"]
    async fn credential_vault_process_writer() -> Result<()> {
        let Some(dir) = std::env::var_os(CHILD_DIR) else {
            return Ok(());
        };
        // Do not start first-use key creation until all writers have been spawned.
        std::io::stdin().read_exact(&mut [0u8])?;
        let vault = MCPRemoteOAuthCredentialVault::new(PathBuf::from(dir));
        for i in 0..WRITES_PER_CHILD {
            let id = format!("{}-{i}", std::process::id());
            vault.store(&id, &credentials(&id)).await?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn credential_vault_concurrent_processes_keep_every_entry() -> Result<()> {
        use openbitfun_services_core::process_manager::create_command;
        let dir = tempfile::tempdir()?;
        let exe = std::env::current_exe()?;
        let mut children = Vec::new();
        for _ in 0..4 {
            children.push(
                create_command(&exe)
                    .args([
                        "--exact",
                        "mcp::auth::tests::credential_vault_process_writer",
                        "--ignored",
                        "--nocapture",
                    ])
                    .env(CHILD_DIR, dir.path())
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::null())
                    .spawn()?,
            );
        }
        for child in &mut children {
            child.stdin.take().unwrap().write_all(&[1])?;
        }
        let mut results = Vec::new();
        for mut child in children {
            results.push((child.id(), child.wait()?));
        }
        let vault = MCPRemoteOAuthCredentialVault::new(dir.path());
        for (pid, status) in results {
            assert!(status.success(), "credential writer {pid} failed: {status}");
            for i in 0..WRITES_PER_CHILD {
                let id = format!("{pid}-{i}");
                assert_eq!(vault.load(&id).await?.unwrap().client_id, id);
            }
        }
        Ok(())
    }

    #[test]
    fn formats_dynamic_registration_errors_into_actionable_guidance() {
        let diag = diagnose_oauth_error(
            MCPOAuthErrorStage::Authorization,
            "github-mcp",
            r#"RegistrationFailed("HTTP 405 Method Not Allowed: dynamic client registration disabled")"#,
        );
        assert_eq!(diag.code, MCPAuthErrorCode::OAuthRegistrationFailed);
        let msg = diag.format_message();
        assert!(msg.contains("OAuth dynamic client registration failed"));
        assert!(msg.contains("RFC 7591"));
        assert!(msg.contains("Bearer token"));

        let redirect_diag = diagnose_oauth_error(
            MCPOAuthErrorStage::Registration,
            "corp-mcp",
            r#"{"error":"invalid_redirect_uri","error_description":"Localhost port not allowlisted"}"#,
        );
        let redirect_msg = redirect_diag.format_message();
        assert!(redirect_msg.contains("Localhost port not allowlisted (invalid_redirect_uri)"));
        assert!(redirect_msg.contains("oauth.callbackPort"));
    }

    #[test]
    fn formats_token_exchange_errors_into_actionable_guidance() {
        let grant = diagnose_oauth_error(
            MCPOAuthErrorStage::TokenExchange,
            "linear-mcp",
            r#"TokenExchangeError: {"error":"invalid_grant","error_description":"Authorization code expired"}"#,
        );
        assert_eq!(grant.code, MCPAuthErrorCode::OAuthTokenExchangeFailed);
        let grant_msg = grant.format_message();
        assert!(grant_msg.contains("OAuth token exchange failed"));
        assert!(grant_msg.contains("Authorization code expired (invalid_grant)"));
        assert!(grant_msg.contains("Start OAuth sign-in again"));

        let scope = diagnose_oauth_error(
            MCPOAuthErrorStage::TokenExchange,
            "slack-mcp",
            r#"{"error":"invalid_scope","error_description":"Scope admin:write not allowed"}"#,
        );
        assert_eq!(scope.code, MCPAuthErrorCode::OAuthTokenExchangeFailed);
        assert!(scope.format_message().contains("oauth.scopes"));
    }

    #[test]
    fn formats_discovery_and_callback_bind_errors_clearly() {
        let discovery = diagnose_oauth_error(
            MCPOAuthErrorStage::Discovery,
            "custom-mcp",
            "HTTP 404 Not Found for /.well-known/oauth-authorization-server",
        );
        assert_eq!(discovery.code, MCPAuthErrorCode::OAuthDiscoveryFailed);
        assert!(discovery.format_message().contains("OAuth discovery failed"));
        assert!(discovery.format_message().contains("Bearer token"));

        let bind = diagnose_oauth_error(
            MCPOAuthErrorStage::CallbackBind,
            "custom-mcp",
            "Failed to bind OAuth callback listener: Address already in use",
        );
        assert!(bind.format_message().contains("oauth.callbackPort"));
    }
}

//! Remote MCP OAuth runtime support.
//!
//! This module owns the file-backed credential store and OAuth bootstrap logic.
//! `openbitfun-core` injects the product data directory and maps errors to its
//! compatibility error type.

use crate::mcp::runtime_error::{
    extract_readable_json_error_detail, MCPAuthErrorCode, MCPAuthErrorDiagnosis,
};
use crate::mcp::server::{MCPServerConfig, MCPServerOAuthConfig};
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use anyhow::{Context, Result};
use async_trait::async_trait;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use rand::RngCore;
use rmcp::transport::auth::OAuthState;

#[doc(hidden)]
pub mod rmcp_compat {
    pub use rmcp::transport::auth::{
        AuthError, AuthorizationManager, CredentialStore, StoredCredentials,
    };
}

use rmcp_compat::{AuthError, AuthorizationManager, CredentialStore, StoredCredentials};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use tokio::net::TcpListener;
use tokio::sync::Mutex;

const NONCE_LEN: usize = 12;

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

#[derive(Serialize, Deserialize, Default)]
struct VaultFile {
    entries: HashMap<String, String>,
}

pub struct MCPRemoteOAuthCredentialVault {
    key_path: PathBuf,
    vault_path: PathBuf,
    lock: Mutex<()>,
}

impl MCPRemoteOAuthCredentialVault {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        let data_dir = data_dir.into();
        Self {
            key_path: data_dir.join(".mcp_oauth_vault.key"),
            vault_path: data_dir.join("mcp_oauth_vault.json"),
            lock: Mutex::new(()),
        }
    }

    async fn ensure_key(&self) -> Result<[u8; 32]> {
        if self.key_path.exists() {
            let bytes = tokio::fs::read(&self.key_path)
                .await
                .context("read MCP OAuth vault key")?;
            if bytes.len() != 32 {
                anyhow::bail!("invalid MCP OAuth vault key length");
            }
            let mut key = [0u8; 32];
            key.copy_from_slice(&bytes);
            return Ok(key);
        }

        if let Some(parent) = self.key_path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }

        let mut key = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut key);
        tokio::fs::write(&self.key_path, key.as_slice())
            .await
            .context("write MCP OAuth vault key")?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ =
                std::fs::set_permissions(&self.key_path, std::fs::Permissions::from_mode(0o600));
        }

        Ok(key)
    }

    fn encrypt_value(key: &[u8; 32], plaintext: &str) -> Result<String> {
        let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| anyhow::anyhow!("{}", e))?;
        let mut nonce = [0u8; NONCE_LEN];
        rand::rngs::OsRng.fill_bytes(&mut nonce);
        let ciphertext = cipher
            .encrypt(Nonce::from_slice(&nonce), plaintext.as_bytes())
            .map_err(|e| anyhow::anyhow!("encrypt: {}", e))?;

        let mut blob = Vec::with_capacity(NONCE_LEN + ciphertext.len());
        blob.extend_from_slice(&nonce);
        blob.extend_from_slice(&ciphertext);
        Ok(B64.encode(blob))
    }

    fn decrypt_value(key: &[u8; 32], blob_b64: &str) -> Result<String> {
        let blob = B64
            .decode(blob_b64)
            .context("base64 decode MCP OAuth vault entry")?;
        if blob.len() <= NONCE_LEN {
            anyhow::bail!("MCP OAuth vault entry too short");
        }

        let (nonce, ciphertext) = blob.split_at(NONCE_LEN);
        let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| anyhow::anyhow!("{}", e))?;
        let plaintext = cipher
            .decrypt(Nonce::from_slice(nonce), ciphertext)
            .map_err(|e| anyhow::anyhow!("decrypt: {}", e))?;
        String::from_utf8(plaintext).context("utf8 decode MCP OAuth vault entry")
    }

    pub async fn load(&self, server_id: &str) -> Result<Option<StoredCredentials>> {
        let _guard = self.lock.lock().await;
        if !self.key_path.exists() || !self.vault_path.exists() {
            return Ok(None);
        }

        let bytes = tokio::fs::read(&self.key_path)
            .await
            .context("read MCP OAuth vault key")?;
        if bytes.len() != 32 {
            anyhow::bail!("invalid MCP OAuth vault key length");
        }
        let mut key = [0u8; 32];
        key.copy_from_slice(&bytes);

        let body = tokio::fs::read_to_string(&self.vault_path)
            .await
            .unwrap_or_default();
        let file: VaultFile = serde_json::from_str(&body).unwrap_or_default();
        let Some(entry) = file.entries.get(server_id) else {
            return Ok(None);
        };

        let plaintext = match Self::decrypt_value(&key, entry) {
            Ok(plaintext) => plaintext,
            Err(error) => {
                log::warn!(
                    "Failed to decrypt MCP OAuth credentials for server {}: {}",
                    server_id,
                    error
                );
                return Ok(None);
            }
        };

        Ok(Some(serde_json::from_str(&plaintext)?))
    }

    pub async fn store(&self, server_id: &str, credentials: &StoredCredentials) -> Result<()> {
        let _guard = self.lock.lock().await;
        let key = self.ensure_key().await?;

        let mut file: VaultFile = if self.vault_path.exists() {
            let body = tokio::fs::read_to_string(&self.vault_path)
                .await
                .unwrap_or_default();
            serde_json::from_str(&body).unwrap_or_default()
        } else {
            VaultFile::default()
        };

        let plaintext = serde_json::to_string(credentials)?;
        let encrypted = Self::encrypt_value(&key, &plaintext)?;
        file.entries.insert(server_id.to_string(), encrypted);

        if let Some(parent) = self.vault_path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }

        tokio::fs::write(&self.vault_path, serde_json::to_string_pretty(&file)?)
            .await
            .context("write MCP OAuth vault")?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ =
                std::fs::set_permissions(&self.vault_path, std::fs::Permissions::from_mode(0o600));
        }

        Ok(())
    }

    pub async fn clear(&self, server_id: &str) -> Result<()> {
        let _guard = self.lock.lock().await;
        if !self.vault_path.exists() {
            return Ok(());
        }

        let body = tokio::fs::read_to_string(&self.vault_path)
            .await
            .unwrap_or_default();
        let mut file: VaultFile = serde_json::from_str(&body).unwrap_or_default();
        file.entries.remove(server_id);

        if file.entries.is_empty() {
            let _ = tokio::fs::remove_file(&self.vault_path).await;
        } else {
            tokio::fs::write(&self.vault_path, serde_json::to_string_pretty(&file)?).await?;
        }

        Ok(())
    }
}

#[derive(Clone)]
pub struct MCPRemoteOAuthCredentialStore {
    data_dir: PathBuf,
    server_id: String,
}

impl MCPRemoteOAuthCredentialStore {
    pub fn new(data_dir: impl Into<PathBuf>, server_id: impl Into<String>) -> Self {
        Self {
            data_dir: data_dir.into(),
            server_id: server_id.into(),
        }
    }
}

#[async_trait]
impl CredentialStore for MCPRemoteOAuthCredentialStore {
    async fn load(&self) -> Result<Option<StoredCredentials>, AuthError> {
        MCPRemoteOAuthCredentialVault::new(self.data_dir.clone())
            .load(&self.server_id)
            .await
            .map_err(|error| AuthError::InternalError(error.to_string()))
    }

    async fn save(&self, credentials: StoredCredentials) -> Result<(), AuthError> {
        MCPRemoteOAuthCredentialVault::new(self.data_dir.clone())
            .store(&self.server_id, &credentials)
            .await
            .map_err(|error| AuthError::InternalError(error.to_string()))
    }

    async fn clear(&self) -> Result<(), AuthError> {
        MCPRemoteOAuthCredentialVault::new(self.data_dir.clone())
            .clear(&self.server_id)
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

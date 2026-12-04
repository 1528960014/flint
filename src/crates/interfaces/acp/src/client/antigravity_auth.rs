//! Host-local account selection for the Antigravity ACP integration.

mod identity;
mod presence;
mod sign_in;
mod usage;

#[cfg(test)]
mod tests;

use std::collections::HashSet;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

use chrono::{DateTime, Utc};
use openbitfun_services_core::{credential_vault::CredentialVault, json_store::JsonFileStore};
use serde::{Deserialize, Serialize};
use tokio::{fs, sync::Mutex};
use uuid::Uuid;

use super::{antigravity, config::AcpClientConfig, requirements::locate_configured_command};
use identity::{GoogleAccountIndex, GoogleIdentity};
use presence::{adc_presence, file_identity, google_login, google_presence, Presence};
use sign_in::RunningFlow;
pub use sign_in::{SignInFlow, SignInRequest};
pub use usage::{AntigravityUsageBucket, AntigravityUsageGroup, AntigravityUsageSnapshot};

const NATIVE_ID: &str = "native";
const ADC_ID: &str = "adc";
const VAULT_UNREADABLE: &str = "antigravity.vault_unreadable";
const SECRET_STORE: &str = "antigravity.secret_store_unavailable";
const SECRET_LOCKED: &str = "antigravity.secret_store_unavailable: credential presence could not be read without unlocking the host store";
const SWITCH_UNVERIFIED: &str = "antigravity.switch_unverified";
const NOT_FOUND: &str = "antigravity.account_not_found";

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum AuthKind {
    GoogleOauth,
    ApiKey,
    Vertex,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    SignedIn,
    SignedOut,
    Checking,
    CliMissing,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    id: String,
    email: Option<String>,
    display_name: Option<String>,
    auth_kind: AuthKind,
    gemini_dir: Option<PathBuf>,
    active: bool,
    last_verified_at: Option<DateTime<Utc>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountList {
    accounts: Vec<Account>,
    active_account_id: Option<String>,
    auth_kind: Option<AuthKind>,
    adc_available: bool,
    cached_google_emails: Vec<String>,
    status: Status,
    backend_available: bool,
    checked_at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'static str>,
}

impl AccountList {
    pub fn active_account_id(&self) -> Option<&str> {
        self.active_account_id.as_deref()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    #[serde(flatten)]
    accounts: AccountList,
    #[serde(skip_serializing_if = "Option::is_none")]
    agy_path: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    default_gemini_dir: Option<PathBuf>,
    flow: Option<SignInFlow>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case", tag = "auth_kind")]
enum Credential {
    GoogleOauth,
    ApiKey { api_key: String },
}

impl Credential {
    fn kind(&self) -> AuthKind {
        match self {
            Self::GoogleOauth => AuthKind::GoogleOauth,
            Self::ApiKey { .. } => AuthKind::ApiKey,
        }
    }
}

#[derive(Deserialize, Serialize)]
struct SavedAccount {
    id: Uuid,
    gemini_dir: PathBuf,
    #[serde(flatten)]
    credential: Credential,
    #[serde(flatten)]
    identity: GoogleIdentity,
    #[serde(default)]
    last_verified_at: Option<DateTime<Utc>>,
}

#[derive(Default, Deserialize, Serialize)]
struct Registry {
    accounts: Vec<SavedAccount>,
    #[serde(default)]
    active_account_id: Option<String>,
}

impl Registry {
    fn find(&self, id: &str) -> Option<&SavedAccount> {
        Uuid::parse_str(id)
            .ok()
            .and_then(|id| self.accounts.iter().find(|account| account.id == id))
    }

    fn account_id(&self) -> Option<&str> {
        self.active_account_id.as_deref()
    }

    fn validate(&self) -> Result<(), &'static str> {
        let mut ids = HashSet::with_capacity(self.accounts.len());
        if self.accounts.iter().any(|account| {
            !ids.insert(account.id)
                || !safe_path_shape(&account.gemini_dir)
                || matches!(&account.credential, Credential::ApiKey { api_key } if !valid_key(api_key))
        }) || self.account_id().is_some_and(|id| {
            id != NATIVE_ID && id != ADC_ID && self.find(id).is_none()
        }) {
            return Err(VAULT_UNREADABLE);
        }
        Ok(())
    }
}

pub struct AntigravityAuth {
    root: PathBuf,
    native_dir: Option<PathBuf>,
    flow: Mutex<Option<RunningFlow>>,
    usage_cache: usage::UsageCache,
}

impl AntigravityAuth {
    pub(super) fn new(user_data_dir: &Path) -> Self {
        Self {
            root: user_data_dir.join("antigravity_accounts"),
            native_dir: dirs::home_dir().map(|home| home.join(".gemini")),
            flow: Mutex::new(None),
            usage_cache: usage::UsageCache::default(),
        }
    }

    pub async fn invalidate_usage_cache(&self) {
        self.usage_cache.clear().await;
    }

    fn vault_path(&self) -> PathBuf {
        self.root.join("accounts.json")
    }

    fn vault(&self) -> CredentialVault {
        CredentialVault::new(self.root.join("accounts.key"), self.vault_path())
    }

    async fn read_registry(&self) -> Result<Registry, &'static str> {
        // Do not create a directory, a lock file or a key during first-run status.
        match fs::metadata(self.vault_path()).await {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Registry::default()),
            Err(_) => return Err(VAULT_UNREADABLE),
            Ok(_) => {}
        }
        let bytes = self
            .vault()
            .get("registry-v1")
            .await
            .map_err(|_| VAULT_UNREADABLE)?
            .ok_or(VAULT_UNREADABLE)?;
        let registry: Registry = serde_json::from_slice(&bytes).map_err(|_| VAULT_UNREADABLE)?;
        registry.validate()?;
        Ok(registry)
    }

    async fn update_registry(
        &self,
        update: impl FnOnce(&mut Registry) -> Result<(), &'static str>,
    ) -> Result<(), &'static str> {
        // Separate transaction and vault locks; the transaction covers read-modify-write
        // across desktop processes using the same data directory.
        let _lock = JsonFileStore
            .acquire_cross_process_lock(&self.root.join("registry"))
            .await
            .map_err(|_| SECRET_STORE)?;
        let mut registry = self.read_registry().await?;
        update(&mut registry)?;
        let bytes = serde_json::to_vec(&registry).map_err(|_| SECRET_STORE)?;
        self.vault()
            .set("registry-v1", &bytes)
            .await
            .map_err(|_| SECRET_STORE)
    }

    fn locate(config: &AcpClientConfig) -> Option<PathBuf> {
        locate_configured_command(&config.command, &config.env)
    }

    pub async fn snapshot(
        &self,
        config: &AcpClientConfig,
        gemini_dir: Option<&str>,
    ) -> Result<Snapshot, &'static str> {
        let agy_path = Self::locate(config);
        let registry = self.read_registry().await?;
        let explicit_dir = gemini_dir.map(validate_path).transpose()?;
        let accounts = self
            .observe(
                &registry,
                config,
                explicit_dir.as_deref(),
                agy_path.is_some(),
            )
            .await;
        let flow = self
            .flow
            .lock()
            .await
            .as_ref()
            .map(|flow| flow.view.clone());
        Ok(Snapshot {
            accounts,
            agy_path,
            default_gemini_dir: config
                .gemini_dir
                .as_ref()
                .map(PathBuf::from)
                .or_else(|| self.native_dir.clone()),
            flow,
        })
    }

    pub async fn list(&self, config: &AcpClientConfig) -> Result<AccountList, &'static str> {
        Ok(self
            .observe(
                &self.read_registry().await?,
                config,
                None,
                Self::locate(config).is_some(),
            )
            .await)
    }

    async fn observe(
        &self,
        registry: &Registry,
        config: &AcpClientConfig,
        explicit_dir: Option<&Path>,
        cli_found: bool,
    ) -> AccountList {
        let native_dir = config
            .gemini_dir
            .as_deref()
            .map(Path::new)
            .or(self.native_dir.as_deref());
        let ((native, native_identity), adc) = tokio::join!(
            google_login(native_dir, &config.env, false, true),
            adc_presence(&config.env),
        );
        let mut accounts = Vec::with_capacity(registry.accounts.len() + 1);
        for account in &registry.accounts {
            let GoogleIdentity {
                email,
                display_name,
            } = if account.credential.kind() == AuthKind::GoogleOauth
                && account.identity.email.is_none()
            {
                // Older vaults predate saved identity metadata. Read their file
                // store without migrating the vault on a passive status call.
                let discovered = file_identity(&account.gemini_dir).await;
                GoogleIdentity {
                    email: discovered.email,
                    display_name: discovered
                        .display_name
                        .or_else(|| account.identity.display_name.clone()),
                }
            } else {
                account.identity.clone()
            };
            accounts.push(Account {
                id: account.id.to_string(),
                email,
                display_name,
                auth_kind: account.credential.kind(),
                gemini_dir: Some(account.gemini_dir.clone()),
                active: false,
                last_verified_at: account.last_verified_at,
            });
        }
        if native == Presence::Present || registry.account_id() == Some(NATIVE_ID) {
            accounts.push(Account {
                id: NATIVE_ID.into(),
                email: native_identity.email,
                display_name: native_identity.display_name,
                auth_kind: AuthKind::GoogleOauth,
                gemini_dir: config.gemini_dir.as_ref().map(PathBuf::from),
                active: false,
                last_verified_at: None,
            });
        }
        let mut cached_google_emails = Vec::<String>::new();
        if let Some(home) = native_dir {
            for email in GoogleAccountIndex::read(home).await.emails() {
                if !accounts
                    .iter()
                    .filter_map(|account| account.email.as_deref())
                    .any(|known| known.eq_ignore_ascii_case(&email))
                    && !cached_google_emails
                        .iter()
                        .any(|known| known.eq_ignore_ascii_case(&email))
                {
                    cached_google_emails.push(email);
                }
            }
        }
        let active = registry.account_id().or(match (native, adc) {
            (Presence::Present, _) => Some(NATIVE_ID),
            (Presence::Absent, Presence::Present) => Some(ADC_ID),
            _ => None,
        });
        for account in &mut accounts {
            account.active = Some(account.id.as_str()) == active;
        }
        let active_kind = match active {
            Some(NATIVE_ID) => Some(AuthKind::GoogleOauth),
            Some(ADC_ID) => Some(AuthKind::Vertex),
            Some(id) => registry.find(id).map(|account| account.credential.kind()),
            None => None,
        };
        let (presence, auth_kind) = if let Some(dir) = explicit_dir {
            if let Some(account) = registry
                .accounts
                .iter()
                .find(|account| account.gemini_dir == dir)
            {
                (
                    account_presence(account, config).await,
                    Some(account.credential.kind()),
                )
            } else {
                let presence = if native_dir == Some(dir) {
                    native
                } else {
                    google_presence(Some(dir), &config.env, true).await
                };
                (presence, Some(AuthKind::GoogleOauth))
            }
        } else {
            let presence = match active {
                Some(NATIVE_ID) => native,
                Some(ADC_ID) => adc,
                Some(id) => match registry.find(id) {
                    Some(account) => account_presence(account, config).await,
                    None => Presence::Absent,
                },
                None if native == Presence::Locked || adc == Presence::Locked => Presence::Locked,
                None => Presence::Absent,
            };
            (presence, active_kind)
        };
        AccountList {
            accounts,
            active_account_id: active.map(str::to_owned),
            auth_kind,
            adc_available: adc == Presence::Present,
            cached_google_emails,
            status: if !cli_found {
                Status::CliMissing
            } else {
                match presence {
                    Presence::Present => Status::SignedIn,
                    Presence::Absent => Status::SignedOut,
                    Presence::Locked => Status::Checking,
                }
            },
            backend_available: true,
            checked_at: Utc::now(),
            error: (presence == Presence::Locked).then_some(SECRET_LOCKED),
        }
    }

    pub async fn switch(
        &self,
        config: &AcpClientConfig,
        id: &str,
    ) -> Result<AccountList, &'static str> {
        let _lease = self.account_mutation().await?;
        let registry = self.read_registry().await?;
        let account = registry.find(id);
        let saved_home = account.map(|account| account.gemini_dir.as_path());
        let presence = if let Some(account) = account {
            self.verify_home(config, &account.gemini_dir).await?;
            account_presence(account, config).await
        } else if id == NATIVE_ID {
            google_presence(
                config
                    .gemini_dir
                    .as_deref()
                    .map(Path::new)
                    .or(self.native_dir.as_deref()),
                &config.env,
                false,
            )
            .await
        } else if id == ADC_ID {
            adc_presence(&config.env).await
        } else {
            return Err(NOT_FOUND);
        };
        match presence {
            Presence::Absent => return Err(SWITCH_UNVERIFIED),
            Presence::Locked => return Err(SECRET_LOCKED),
            Presence::Present => {}
        }
        self.update_registry(|registry| {
            if saved_home.is_some()
                && registry
                    .find(id)
                    .map(|account| account.gemini_dir.as_path())
                    != saved_home
            {
                return Err(NOT_FOUND);
            }
            registry.active_account_id = Some(id.to_owned());
            Ok(())
        })
        .await?;
        self.list(config).await
    }

    pub async fn remove(
        &self,
        config: &AcpClientConfig,
        id: &str,
    ) -> Result<AccountList, &'static str> {
        let _lease = self.account_mutation().await?;
        if matches!(id, NATIVE_ID | ADC_ID) {
            let registry = self.read_registry().await?;
            let observed = self.observe(&registry, config, None, false).await;
            return if observed.active_account_id.as_deref() == Some(id) {
                Err("antigravity.account_in_use")
            } else {
                Err(NOT_FOUND)
            };
        }
        self.update_registry(|registry| {
            if registry
                .account_id()
                .and_then(|active| registry.find(active))
                .zip(registry.find(id))
                .is_some_and(|(active, removed)| active.id == removed.id)
            {
                return Err("antigravity.account_in_use");
            }
            let id = registry.find(id).ok_or(NOT_FOUND)?.id;
            // Never delete a user's home or disrupt a process still using this directory.
            registry.accounts.retain(|account| account.id != id);
            Ok(())
        })
        .await?;
        self.list(config).await
    }

    pub async fn set_api_key(
        &self,
        config: &AcpClientConfig,
        key: &str,
        gemini_dir: Option<&str>,
    ) -> Result<AccountList, &'static str> {
        let key = key.trim();
        if !valid_key(key) {
            return Err(
                "antigravity.invalid_response: expected a nonempty, single-line Gemini API key",
            );
        }
        let _lease = self.account_mutation().await?;
        let id = Uuid::new_v4();
        let home = self.account_home(config, gemini_dir, id).await?;
        let registry = self.read_registry().await?;
        if !registry
            .accounts
            .iter()
            .any(|account| account.gemini_dir == home)
        {
            ensure_unshared_home(&registry, &home)?;
            ensure_empty_home(&home).await?;
        }
        self.update_registry(|registry| {
            if let Some(account) = registry
                .accounts
                .iter_mut()
                .find(|account| account.gemini_dir == home)
            {
                if !matches!(account.credential, Credential::ApiKey { .. }) {
                    return Err(SWITCH_UNVERIFIED);
                }
                account.credential = Credential::ApiKey {
                    api_key: key.to_owned(),
                };
                account.last_verified_at = None;
                registry.active_account_id = Some(account.id.to_string());
                return Ok(());
            }
            ensure_unshared_home(registry, &home)?;
            registry.accounts.push(SavedAccount {
                id,
                gemini_dir: home,
                credential: Credential::ApiKey {
                    api_key: key.to_owned(),
                },
                identity: GoogleIdentity::default(),
                last_verified_at: None,
            });
            registry.active_account_id = Some(id.to_string());
            Ok(())
        })
        .await?;
        self.list(config).await
    }

    async fn account_home(
        &self,
        config: &AcpClientConfig,
        hint: Option<&str>,
        id: Uuid,
    ) -> Result<PathBuf, &'static str> {
        let path = match hint {
            Some(hint) => validate_path(hint)?,
            None => self.root.join("homes").join(id.to_string()),
        };
        let path = self.verify_home(config, &path).await?;
        fs::create_dir_all(&path).await.map_err(|_| SECRET_STORE)?;
        self.verify_home(config, &path).await
    }

    async fn verify_home(
        &self,
        config: &AcpClientConfig,
        path: &Path,
    ) -> Result<PathBuf, &'static str> {
        let path = canonical_home(path).await?;
        for native in config
            .gemini_dir
            .as_deref()
            .map(Path::new)
            .into_iter()
            .chain(self.native_dir.as_deref())
        {
            if overlaps(&path, &canonical_home(native).await?) {
                return Err("antigravity.switch_unverified: an isolated account cannot use the native Gemini directory");
            }
        }
        Ok(path)
    }

    pub(super) async fn launch_account(
        &self,
        config: &AcpClientConfig,
    ) -> Result<Option<LaunchAccount>, &'static str> {
        self.launch_account_for_id(config, None)
            .await
            .map(|(account, _)| account)
    }

    /// Resolve the currently selected global Antigravity account ID without
    /// modifying any home directory on disk.
    pub async fn active_account_id(
        &self,
        config: &AcpClientConfig,
    ) -> Result<String, &'static str> {
        let registry = self.read_registry().await?;
        Ok(match registry.account_id() {
            Some(id) => id.to_owned(),
            None => {
                let native = config
                    .gemini_dir
                    .as_deref()
                    .map(Path::new)
                    .or(self.native_dir.as_deref());
                if adc_presence(&config.env).await == Presence::Present
                    && google_presence(native, &config.env, false).await == Presence::Absent
                {
                    ADC_ID.to_owned()
                } else {
                    NATIVE_ID.to_owned()
                }
            }
        })
    }

    /// Check whether `remote_session_id` exists on disk inside a different
    /// Antigravity account home (and not in `active_account_id`). Used for
    /// legacy sessions created before per-session account binding existed.
    pub(super) async fn remote_session_belongs_to_other_account(
        &self,
        config: &AcpClientConfig,
        active_account_id: &str,
        remote_session_id: &str,
    ) -> bool {
        let remote_id = remote_session_id.trim();
        if remote_id.is_empty()
            || remote_id.contains('/')
            || remote_id.contains('\\')
            || remote_id.contains("..")
        {
            return false;
        }
        let has_session_in_home = |home: &Path| {
            let cli_root = home.join(presence::APP_DATA);
            cli_root.join("brain").join(remote_id).exists()
                || cli_root
                    .join("conversations")
                    .join(format!("{remote_id}.pb"))
                    .exists()
        };
        let Ok(registry) = self.read_registry().await else {
            return false;
        };
        let native = config
            .gemini_dir
            .as_deref()
            .map(Path::new)
            .or(self.native_dir.as_deref());

        // If the active account already has this remote session on disk, keep it.
        match active_account_id {
            NATIVE_ID => {
                if native.is_some_and(has_session_in_home) {
                    return false;
                }
            }
            ADC_ID => {}
            id => {
                if let Some(account) = registry.find(id) {
                    if let Ok(home) = self.verify_home(config, &account.gemini_dir).await {
                        if has_session_in_home(&home) {
                            return false;
                        }
                    }
                }
            }
        }

        // Only treat it as belonging to another account if we actually find it
        // in another account's home directory.
        for account in &registry.accounts {
            let id = account.id.to_string();
            if id == active_account_id {
                continue;
            }
            if let Ok(home) = self.verify_home(config, &account.gemini_dir).await {
                if has_session_in_home(&home) {
                    return true;
                }
            }
        }
        if active_account_id != NATIVE_ID && native.is_some_and(has_session_in_home) {
            return true;
        }
        false
    }

    /// Resolve the Antigravity launch account, preferring `preferred_account_id`
    /// when provided and still usable (for resuming historical sessions under
    /// the account that created them), otherwise falling back to the globally
    /// active account. Returns `(launch_account, resolved_account_id)`.
    pub(super) async fn launch_account_for_id(
        &self,
        config: &AcpClientConfig,
        preferred_account_id: Option<&str>,
    ) -> Result<(Option<LaunchAccount>, Option<String>), &'static str> {
        let registry = self.read_registry().await?;
        let preferred = preferred_account_id
            .map(str::trim)
            .filter(|id| !id.is_empty());
        if let Some(id) = preferred {
            match self.resolve_account_by_id(&registry, config, id).await {
                Ok(Some(resolved)) => return Ok((Some(resolved), Some(id.to_string()))),
                Ok(None) if id == NATIVE_ID => {
                    let native = config
                        .gemini_dir
                        .as_deref()
                        .map(Path::new)
                        .or(self.native_dir.as_deref());
                    if google_presence(native, &config.env, false).await == Presence::Present {
                        return Ok((None, Some(NATIVE_ID.to_string())));
                    }
                    log::warn!(
                        "Preferred Antigravity native account is not signed in; falling back to active account"
                    );
                }
                Ok(None) => {}
                Err(reason) => {
                    log::warn!(
                        "Preferred Antigravity account '{}' is unavailable ({}); falling back to active account",
                        id,
                        reason
                    );
                }
            }
        }
        match registry.account_id() {
            None => {
                let native = config
                    .gemini_dir
                    .as_deref()
                    .map(Path::new)
                    .or(self.native_dir.as_deref());
                if adc_presence(&config.env).await == Presence::Present
                    && google_presence(native, &config.env, false).await == Presence::Absent
                {
                    return Ok((Some(LaunchAccount::Vertex), Some(ADC_ID.to_string())));
                }
                Ok((None, Some(NATIVE_ID.to_string())))
            }
            Some(NATIVE_ID) => Ok((None, Some(NATIVE_ID.to_string()))),
            Some(ADC_ID) => {
                if adc_presence(&config.env).await != Presence::Present {
                    return Err("antigravity.not_signed_in: Application Default Credentials are unavailable on the execution host");
                }
                Ok((Some(LaunchAccount::Vertex), Some(ADC_ID.to_string())))
            }
            Some(id) => {
                let resolved = self.resolve_account_by_id(&registry, config, id).await?;
                Ok((resolved, Some(id.to_string())))
            }
        }
    }

    async fn resolve_account_by_id(
        &self,
        registry: &Registry,
        config: &AcpClientConfig,
        id: &str,
    ) -> Result<Option<LaunchAccount>, &'static str> {
        match id {
            NATIVE_ID => Ok(None),
            ADC_ID => {
                if adc_presence(&config.env).await != Presence::Present {
                    return Err("antigravity.not_signed_in: Application Default Credentials are unavailable on the execution host");
                }
                Ok(Some(LaunchAccount::Vertex))
            }
            id => {
                let account = registry.find(id).ok_or(NOT_FOUND)?;
                let home = self.verify_home(config, &account.gemini_dir).await?;
                if account_presence(account, config).await != Presence::Present {
                    return Err("antigravity.not_signed_in: the selected Antigravity account has no readable credential");
                }
                let (method, key) = match &account.credential {
                    Credential::GoogleOauth => (LaunchMethod::Google, None),
                    Credential::ApiKey { api_key } => (LaunchMethod::ApiKey, Some(api_key.clone())),
                };
                self.prepare_home(&home, method).await?;
                Ok(Some(LaunchAccount::Isolated { home, key }))
            }
        }
    }

    async fn prepare_home(&self, home: &Path, method: LaunchMethod) -> Result<(), &'static str> {
        let app_dir = home.join(presence::APP_DATA);
        fs::create_dir_all(&app_dir)
            .await
            .map_err(|_| SECRET_STORE)?;
        let metadata = fs::symlink_metadata(&app_dir)
            .await
            .map_err(|_| SWITCH_UNVERIFIED)?;
        if openbitfun_services_core::bounded_fs::is_symlink_or_reparse(&metadata)
            || !metadata.is_dir()
        {
            return Err(SWITCH_UNVERIFIED);
        }
        let path = app_dir.join("settings.json");
        let mut settings = match fs::symlink_metadata(&path).await {
            Ok(metadata)
                if metadata.is_file()
                    && !openbitfun_services_core::bounded_fs::is_symlink_or_reparse(&metadata) =>
            {
                JsonFileStore
                    .read_optional::<serde_json::Map<String, serde_json::Value>>(&path)
                    .await
                    .map_err(|_| SWITCH_UNVERIFIED)?
                    .unwrap_or_default()
            }
            Err(error) if error.kind() == ErrorKind::NotFound => serde_json::Map::new(),
            _ => return Err(SWITCH_UNVERIFIED),
        };
        let new_settings = match method {
            LaunchMethod::Google => settings.remove("modelProvider").is_some(),
            LaunchMethod::ApiKey
                if settings
                    .get("modelProvider")
                    .and_then(|value| value.as_str())
                    == Some("gemini") =>
            {
                false
            }
            LaunchMethod::ApiKey => {
                settings.insert("modelProvider".into(), "gemini".into());
                true
            }
        };
        if new_settings {
            JsonFileStore
                .write_atomic_strict(&path, &settings)
                .await
                .map_err(|_| SECRET_STORE)?;
        }
        Ok(())
    }
}

enum LaunchMethod {
    Google,
    ApiKey,
}

pub(super) enum LaunchAccount {
    Isolated { home: PathBuf, key: Option<String> },
    Vertex,
}

impl LaunchAccount {
    pub(super) fn home(&self) -> Option<&Path> {
        match self {
            Self::Isolated { home, .. } => Some(home),
            Self::Vertex => None,
        }
    }

    pub(super) fn apply(&self, command: &mut tokio::process::Command) {
        if let Self::Isolated { home, key } = self {
            sign_in::use_isolated_home(command, home);
            if let Some(key) = key {
                command.env(antigravity::API_KEY, key);
            }
        }
    }

    pub(super) fn uses_adc(&self) -> bool {
        matches!(self, Self::Vertex)
    }
}

async fn account_presence(account: &SavedAccount, config: &AcpClientConfig) -> Presence {
    match &account.credential {
        Credential::GoogleOauth => {
            google_presence(Some(&account.gemini_dir), &config.env, true).await
        }
        Credential::ApiKey { .. } => Presence::Present,
    }
}

fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 16_384
        && !key.chars().any(|ch| ch.is_control() || ch.is_whitespace())
}

fn safe_path_shape(path: &Path) -> bool {
    path.is_absolute()
        && path.parent().is_some_and(|parent| parent != Path::new(""))
        && !path
            .components()
            .any(|part| matches!(part, Component::ParentDir | Component::CurDir))
        && path
            .to_str()
            .is_some_and(|path| !path.chars().any(char::is_control))
}

fn validate_path(path: &str) -> Result<PathBuf, &'static str> {
    let path = Path::new(path);
    if !safe_path_shape(path) {
        return Err(
            "antigravity.switch_unverified: Gemini directory must be a safe absolute host path",
        );
    }
    #[cfg(windows)]
    if !matches!(path.components().next(), Some(Component::Prefix(part)) if matches!(part.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)))
    {
        return Err("antigravity.switch_unverified: Gemini directory must be on a local drive");
    }
    Ok(path.to_path_buf())
}

async fn canonical_home(path: &Path) -> Result<PathBuf, &'static str> {
    validate_path(path.to_str().ok_or(SWITCH_UNVERIFIED)?)?;
    let mut ancestor = path;
    loop {
        match fs::canonicalize(ancestor).await {
            Ok(real) if fs::metadata(&real).await.is_ok_and(|entry| entry.is_dir()) => {
                let path = real.join(path.strip_prefix(ancestor).map_err(|_| SWITCH_UNVERIFIED)?);
                return validate_path(path.to_str().ok_or(SWITCH_UNVERIFIED)?);
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                if !matches!(fs::symlink_metadata(ancestor).await, Err(error) if error.kind() == ErrorKind::NotFound)
                {
                    return Err(SWITCH_UNVERIFIED);
                }
                ancestor = ancestor.parent().ok_or(SWITCH_UNVERIFIED)?;
            }
            _ => return Err(SWITCH_UNVERIFIED),
        }
    }
}

fn overlaps(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    {
        let a = a.to_string_lossy().to_lowercase();
        let b = b.to_string_lossy().to_lowercase();
        let a = Path::new(&a);
        let b = Path::new(&b);
        a.starts_with(b) || b.starts_with(a)
    }
    #[cfg(not(windows))]
    {
        a.starts_with(b) || b.starts_with(a)
    }
}

fn ensure_unshared_home(registry: &Registry, home: &Path) -> Result<(), &'static str> {
    if registry
        .accounts
        .iter()
        .any(|account| overlaps(home, &account.gemini_dir))
    {
        return Err("antigravity.switch_unverified: another saved account already uses this Gemini directory");
    }
    Ok(())
}

async fn ensure_empty_home(home: &Path) -> Result<(), &'static str> {
    if fs::read_dir(home)
        .await
        .map_err(|_| SWITCH_UNVERIFIED)?
        .next_entry()
        .await
        .map_err(|_| SWITCH_UNVERIFIED)?
        .is_some()
    {
        return Err("antigravity.switch_unverified: a new isolated account requires an empty Gemini directory");
    }
    Ok(())
}

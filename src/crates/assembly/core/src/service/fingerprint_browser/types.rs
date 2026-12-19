use serde::{Deserialize, Serialize};

pub use openbitfun_config_contracts::BrowserEngineKind;

pub const DEFAULT_FINGERPRINT_PROFILE_ID: &str = "agent-default";
pub const DEFAULT_FINGERPRINT_BRAND: &str = "Chrome";
/// Default idle seconds before a running fingerprint browser is recycled (0 = off).
pub const DEFAULT_IDLE_TIMEOUT_SECS: u64 = 300;
/// WebDriver BiDi protocol identifier for `RunningBrowserInstance::protocol`.
pub const BROWSER_PROTOCOL_BIDI: &str = "bidi";
/// Chrome DevTools Protocol identifier for `RunningBrowserInstance::protocol`.
pub const BROWSER_PROTOCOL_CDP: &str = "cdp";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum KernelSource {
    Bundled,
    ManagedRelease,
    LocalImport,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KernelManifest {
    pub version: String,
    pub tag: String,
    pub executable_path: String,
    pub install_dir: String,
    pub source: KernelSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    pub installed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FingerprintProfile {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// 32-bit deterministic seed passed via `--fingerprint=<seed>`.
    pub seed: u32,
    /// Optional OS platform override (`windows`, `macos`, `linux`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    /// Optional OS version string (`--fingerprint-platform-version`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform_version: Option<String>,
    /// Browser brand exposed in UA / Client Hints (`Chrome`, `Edge`, `Opera`, `Vivaldi`).
    #[serde(default = "default_brand")]
    pub brand: String,
    /// Optional explicit brand version (`--fingerprint-brand-version`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brand_version: Option<String>,
    /// Optional CPU core count (`--fingerprint-hardware-concurrency`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hardware_concurrency: Option<u32>,
    /// Optional IANA timezone (`--timezone`, e.g. `Asia/Shanghai`, `America/Los_Angeles`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
    /// Optional browser UI language (`--lang`, e.g. `zh-CN`, `en-US`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
    /// Optional Accept-Language header (`--accept-lang`, e.g. `zh-CN,zh,en-US,en`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accept_lang: Option<String>,
    /// Optional proxy URL (`http://...`, `socks5://...`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_server: Option<String>,
    /// Optional list of spoofing subsystems to disable (`font`, `audio`, `canvas`, `clientrects`, `gpu`).
    #[serde(default)]
    pub disable_spoofing: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

fn default_brand() -> String {
    DEFAULT_FINGERPRINT_BRAND.to_string()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FingerprintProfileUpsert {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub seed: Option<u32>,
    #[serde(default)]
    pub platform: Option<String>,
    #[serde(default)]
    pub platform_version: Option<String>,
    #[serde(default)]
    pub brand: Option<String>,
    #[serde(default)]
    pub brand_version: Option<String>,
    #[serde(default)]
    pub hardware_concurrency: Option<u32>,
    #[serde(default)]
    pub timezone: Option<String>,
    #[serde(default)]
    pub lang: Option<String>,
    #[serde(default)]
    pub accept_lang: Option<String>,
    #[serde(default)]
    pub proxy_server: Option<String>,
    #[serde(default)]
    pub disable_spoofing: Option<Vec<String>>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum LaunchMode {
    /// Interactive headed browser window without remote debugging so the user
    /// can complete logins/challenges manually with the exact same fingerprint.
    Login,
    /// Automation-ready instance exposing a loopback CDP endpoint.
    Cdp,
}

impl Default for LaunchMode {
    fn default() -> Self {
        Self::Cdp
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RunningBrowserInstance {
    pub profile_id: String,
    pub profile_name: String,
    pub pid: u32,
    pub mode: LaunchMode,
    pub headed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cdp_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cdp_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ws_endpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine: Option<BrowserEngineKind>,
    /// Loopback WebDriver BiDi endpoint (`ws://127.0.0.1:<port>/session`) for
    /// camoufox instances; absent for legacy CDP instances.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bidi_url: Option<String>,
    /// `"bidi"` for camoufox instances, `"cdp"` for chromium instances.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
    pub user_data_dir: String,
    pub started_at: String,
}

impl RunningBrowserInstance {
    /// Effective engine of this instance (defaults to chromium for legacy
    /// persisted instances saved before the dual-engine model existed).
    pub fn effective_engine(&self) -> BrowserEngineKind {
        self.engine.unwrap_or(BrowserEngineKind::Chromium)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FingerprintBrowserDownloadProgress {
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub downloaded_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FingerprintBrowserStatus {
    pub enabled: bool,
    pub use_with_slipwing: bool,
    pub installed: bool,
    pub kernel_source: Option<KernelSource>,
    pub kernel_version: Option<String>,
    pub executable_path: Option<String>,
    pub custom_executable_path: Option<String>,
    pub download_mirror_prefix: Option<String>,
    pub runtime_dir: String,
    pub profiles_dir: String,
    pub default_profile_id: String,
    pub slipwing_injected: bool,
    pub installing: bool,
    pub profiles: Vec<FingerprintProfile>,
    pub running_instances: Vec<RunningBrowserInstance>,
    /// Engine currently backing the kernel (`camoufox` default, `chromium`
    /// when the legacy fingerprint-chromium install is being reused).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine: Option<BrowserEngineKind>,
    /// Engine the user configured (`camoufox` by default). When it differs
    /// from `engine`, the configured engine's kernel is not installed locally
    /// and the runtime is serving the fallback `chromium` kernel instead.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configured_engine: Option<BrowserEngineKind>,
    /// Idle recycle timeout from config (0 = disabled), surfaced for UIs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle_timeout_secs: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::service::config::types::FingerprintBrowserConfig;

    #[test]
    fn engine_kind_defaults_to_camoufox_and_serializes_snake_case() {
        assert_eq!(BrowserEngineKind::default(), BrowserEngineKind::Camoufox);
        assert_eq!(
            serde_json::to_value(BrowserEngineKind::Camoufox).unwrap(),
            serde_json::json!("camoufox")
        );
        assert_eq!(
            serde_json::to_value(BrowserEngineKind::Chromium).unwrap(),
            serde_json::json!("chromium")
        );
        assert_eq!(
            serde_json::from_value::<BrowserEngineKind>(serde_json::json!("chromium")).unwrap(),
            BrowserEngineKind::Chromium
        );
    }

    #[test]
    fn config_without_engine_key_deserializes_as_camoufox_default() {
        // Old persisted config with no `engine` / `idleTimeoutSecs` keys.
        let old: FingerprintBrowserConfig =
            serde_json::from_value(serde_json::json!({"enabled": true})).unwrap();
        assert_eq!(old.engine, BrowserEngineKind::Camoufox);
        assert_eq!(old.idle_timeout_secs, 300);

        // Explicit values survive (config container serializes camelCase).
        let explicit: FingerprintBrowserConfig = serde_json::from_value(serde_json::json!({
            "engine": "chromium",
            "idleTimeoutSecs": 0
        }))
        .unwrap();
        assert_eq!(explicit.engine, BrowserEngineKind::Chromium);
        assert_eq!(explicit.idle_timeout_secs, 0);
        assert_eq!(explicit.engine.as_str(), "chromium");
    }

    #[test]
    fn status_reports_engine_and_configured_engine_with_camel_case_keys() {
        let cfg = FingerprintBrowserConfig::default();
        let fallback_status = FingerprintBrowserStatus {
            enabled: true,
            use_with_slipwing: true,
            installed: true,
            kernel_source: Some(KernelSource::Bundled),
            kernel_version: Some("150.0.7871.186".to_string()),
            executable_path: Some("C:/bundled/fingerprint-chromium/chrome.exe".to_string()),
            custom_executable_path: None,
            download_mirror_prefix: None,
            runtime_dir: "C:/data/runtimes/fingerprint-chromium".to_string(),
            profiles_dir: "C:/data/fingerprint-browser".to_string(),
            default_profile_id: DEFAULT_FINGERPRINT_PROFILE_ID.to_string(),
            slipwing_injected: true,
            installing: false,
            profiles: Vec::new(),
            running_instances: Vec::new(),
            engine: Some(BrowserEngineKind::Chromium),
            configured_engine: Some(cfg.engine),
            idle_timeout_secs: Some(cfg.idle_timeout_secs),
            error: None,
        };

        // Configured camoufox + effective chromium = fallback active; the UI
        // must be able to detect this purely from the serialized status.
        assert_eq!(fallback_status.configured_engine, Some(BrowserEngineKind::Camoufox));
        assert_eq!(fallback_status.engine, Some(BrowserEngineKind::Chromium));
        let value = serde_json::to_value(&fallback_status).unwrap();
        assert_eq!(value["engine"], serde_json::json!("chromium"));
        assert_eq!(value["configuredEngine"], serde_json::json!("camoufox"));
        assert_eq!(value["idleTimeoutSecs"], serde_json::json!(300));

        // Legacy status payloads without `configuredEngine` still deserialize.
        let mut legacy_value = value.clone();
        legacy_value.as_object_mut().unwrap().remove("configuredEngine");
        let legacy: FingerprintBrowserStatus = serde_json::from_value(legacy_value).unwrap();
        assert_eq!(legacy.configured_engine, None);
        assert_eq!(legacy.engine, Some(BrowserEngineKind::Chromium));

        // Ready state without fallback: engine == configuredEngine.
        let ready = FingerprintBrowserStatus {
            engine: Some(BrowserEngineKind::Camoufox),
            configured_engine: Some(BrowserEngineKind::Camoufox),
            kernel_source: Some(KernelSource::ManagedRelease),
            kernel_version: Some("v159.0-beta.48".to_string()),
            ..fallback_status
        };
        assert_eq!(ready.engine, ready.configured_engine);
    }

    #[test]
    fn running_instance_from_legacy_json_keeps_optional_fields_empty() {
        let legacy: RunningBrowserInstance = serde_json::from_value(serde_json::json!({
            "profileId": "agent-default",
            "profileName": "Agent 默认环境",
            "pid": 1234,
            "mode": "cdp",
            "headed": false,
            "cdpPort": 9222,
            "cdpUrl": "http://127.0.0.1:9222",
            "userDataDir": "C:/tmp/profile",
            "startedAt": "2026-12-07T00:00:00Z"
        }))
        .unwrap();
        assert_eq!(legacy.effective_engine(), BrowserEngineKind::Chromium);
        assert!(legacy.bidi_url.is_none());
        assert!(legacy.protocol.is_none());

        let bidi: RunningBrowserInstance = serde_json::from_value(serde_json::json!({
            "profileId": "agent-default",
            "profileName": "Agent 默认环境",
            "pid": 1234,
            "mode": "cdp",
            "headed": false,
            "engine": "camoufox",
            "bidiUrl": "ws://127.0.0.1:9333/session",
            "protocol": "bidi",
            "userDataDir": "C:/tmp/profile",
            "startedAt": "2026-12-07T00:00:00Z"
        }))
        .unwrap();
        assert_eq!(bidi.effective_engine(), BrowserEngineKind::Camoufox);
        assert_eq!(bidi.protocol.as_deref(), Some("bidi"));
        assert_eq!(bidi.bidi_url.as_deref(), Some("ws://127.0.0.1:9333/session"));
    }
}

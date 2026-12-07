use serde::{Deserialize, Serialize};

pub const DEFAULT_FINGERPRINT_PROFILE_ID: &str = "agent-default";
pub const DEFAULT_FINGERPRINT_BRAND: &str = "Chrome";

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
    pub user_data_dir: String,
    pub started_at: String,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

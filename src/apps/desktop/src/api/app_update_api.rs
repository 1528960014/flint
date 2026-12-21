//! In-app staged and GitHub Release updater for Flint Desktop.
//!
//! Supports two unified update flows:
//! 1. Local staged updates (`<install_dir>/_staged-update`), produced by local or remote
//!    preview staging pipelines.
//! 2. GitHub Releases (`YunMengXue42/flint`), including pre-releases, with single-flight
//!    deduplicated streaming download, SHA-256 verification against `SHA256SUMS.txt`,
//!    Flint brand-guard validation, atomic staging, backup to `_rollback-backup`,
//!    and one-click detached restart & swap.

use chrono::Utc;
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, OnceLock};
use tauri::AppHandle;
use tokio::sync::Mutex;

const DEFAULT_GITHUB_REPO: &str = "YunMengXue42/flint";
const DEFAULT_RELEASES_MIRROR_URL: &str = "https://leiyuyun.com/api/releases";
const FLINT_PRODUCT_ID: &str = "flint";
const FLINT_DATA_NAMESPACE: &str = "flint";
const FLINT_BINARY_NAME: &str = "flint-desktop";
const FLINT_BUNDLE_ID_MARKER: &[u8] = b"dev.yunmeng.flint";
const PROGRESS_EVENT_NAME: &str = "app-update://progress";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StagedUpdateInfo {
    pub stage_dir: String,
    pub source: String,
    pub release_tag: Option<String>,
    pub source_revision: Option<String>,
    pub frontend_revision: Option<String>,
    pub binary_sha256: String,
    pub binary_bytes: u64,
    pub staged_at_utc: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteReleaseInfo {
    pub tag_name: String,
    pub name: String,
    pub body: String,
    pub html_url: String,
    pub published_at: Option<String>,
    pub prerelease: bool,
    pub asset_name: String,
    pub asset_url: String,
    pub asset_size: u64,
    pub checksums_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgressState {
    pub phase: String,
    pub release_tag: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: Option<u8>,
    pub error: Option<String>,
}

impl Default for DownloadProgressState {
    fn default() -> Self {
        Self {
            phase: "idle".to_string(),
            release_tag: None,
            downloaded_bytes: 0,
            total_bytes: None,
            percent: None,
            error: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateStatus {
    pub current_version: String,
    pub installed_release_tag: Option<String>,
    pub installed_git_head: Option<String>,
    pub installed_frontend_revision: Option<String>,
    pub install_dir: String,
    pub can_self_update: bool,
    pub repo: String,
    pub staged: Option<StagedUpdateInfo>,
    pub latest_release: Option<RemoteReleaseInfo>,
    pub update_available: bool,
    pub download: DownloadProgressState,
    pub last_checked_at_utc: Option<String>,
}

#[derive(Debug, Default)]
struct UpdaterRuntimeState {
    latest_release: Option<RemoteReleaseInfo>,
    last_checked_at_utc: Option<String>,
    download: DownloadProgressState,
    in_flight_tag: Option<String>,
}

fn updater_state() -> &'static Arc<Mutex<UpdaterRuntimeState>> {
    static STATE: OnceLock<Arc<Mutex<UpdaterRuntimeState>>> = OnceLock::new();
    STATE.get_or_init(|| Arc::new(Mutex::new(UpdaterRuntimeState::default())))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProductGuardManifest {
    product_id: String,
    data_namespace: String,
    binary_name: String,
    #[serde(default)]
    bundle_id: Option<String>,
    #[serde(default)]
    source_revision: Option<String>,
    #[serde(default)]
    frontend_revision: Option<String>,
    #[serde(default)]
    binary_sha256: Option<String>,
    #[serde(default)]
    staged_at_utc: Option<String>,
    #[serde(default)]
    release_tag: Option<String>,
    #[serde(default)]
    source: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstalledVersionJson {
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    release_tag: Option<String>,
    #[serde(default)]
    git_head: Option<String>,
    #[serde(default)]
    frontend_revision: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    body: Option<String>,
    html_url: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<GitHubReleaseAsset>,
}

#[derive(Debug, Deserialize)]
struct GitHubReleaseAsset {
    name: String,
    browser_download_url: String,
    size: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MirrorReleaseAsset {
    name: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    github_url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MirrorReleaseItem {
    tag: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    highlights: Vec<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<MirrorReleaseAsset>,
}

#[derive(Debug, Deserialize)]
struct MirrorReleasesEnvelope {
    #[serde(default)]
    releases: Vec<MirrorReleaseItem>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DownloadAppUpdateRequest {
    pub release_tag: Option<String>,
}

fn configured_repo() -> String {
    std::env::var("FLINT_UPDATE_REPO")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_GITHUB_REPO.to_string())
}

fn resolve_install_dir() -> Result<PathBuf, String> {
    if let Ok(override_dir) = std::env::var("FLINT_INSTALL_DIR") {
        let trimmed = override_dir.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    let exe = std::env::current_exe()
        .map_err(|e| format!("Failed to resolve current executable path: {e}"))?;
    exe.parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "Current executable has no parent directory".to_string())
}

fn is_dir_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".flint-write-probe-{}", std::process::id()));
    match File::create(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn read_installed_version_info(
    install_dir: &Path,
) -> (Option<String>, Option<String>, Option<String>, Option<String>) {
    let version_path = install_dir.join("version.json");
    let mut version = None;
    let mut release_tag = None;
    let mut git_head = None;
    let mut frontend_revision = None;

    if let Ok(raw) = fs::read_to_string(&version_path) {
        let trimmed = raw.trim_start_matches('\u{feff}');
        if let Ok(parsed) = serde_json::from_str::<InstalledVersionJson>(trimmed) {
            version = parsed.version;
            release_tag = parsed.release_tag;
            git_head = parsed.git_head;
            frontend_revision = parsed.frontend_revision.and_then(|v| {
                v.as_str()
                    .map(ToString::to_string)
                    .or_else(|| v.get("revision").and_then(|r| r.as_str()).map(ToString::to_string))
            });
        }
    }

    if frontend_revision.is_none() {
        let rev_path = install_dir.join("frontend").join("dist").join("frontend-revision.json");
        if let Ok(raw) = fs::read_to_string(rev_path) {
            let trimmed = raw.trim_start_matches('\u{feff}');
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
                frontend_revision = val
                    .get("revision")
                    .and_then(|r| r.as_str())
                    .map(ToString::to_string);
            }
        }
    }

    (version, release_tag, git_head, frontend_revision)
}

fn file_sha256_hex(path: &Path) -> Result<(String, u64), String> {
    let mut file = File::open(path)
        .map_err(|e| format!("Failed to open {} for hashing: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("Failed reading {}: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total += n as u64;
    }
    Ok((format!("{:x}", hasher.finalize()), total))
}

fn binary_contains_marker(path: &Path, marker: &[u8]) -> Result<bool, String> {
    let bytes = fs::read(path)
        .map_err(|e| format!("Failed to read {}: {e}", path.display()))?;
    if bytes.len() < 2 || &bytes[..2] != b"MZ" {
        return Ok(false);
    }
    Ok(bytes.windows(marker.len()).any(|w| w == marker))
}

fn inspect_staged_update(install_dir: &Path) -> Option<StagedUpdateInfo> {
    let stage_dir = install_dir.join("_staged-update");
    if !stage_dir.is_dir() {
        return None;
    }
    validate_staged_dir(&stage_dir).ok()
}

fn validate_staged_dir(stage_dir: &Path) -> Result<StagedUpdateInfo, String> {
    let staged_exe = stage_dir.join("flint-desktop.exe");
    let staged_index = stage_dir.join("frontend").join("dist").join("index.html");
    let guard_path = stage_dir.join("flint-product-guard.json");

    if !staged_exe.is_file() {
        return Err(format!("Missing staged executable: {}", staged_exe.display()));
    }
    if !staged_index.is_file() {
        return Err(format!(
            "Missing staged frontend bundle: {}",
            staged_index.display()
        ));
    }
    if !guard_path.is_file() {
        return Err(format!(
            "Missing flint-product-guard.json in {}",
            stage_dir.display()
        ));
    }

    let raw_guard = fs::read_to_string(&guard_path)
        .map_err(|e| format!("Failed to read product guard manifest: {e}"))?;
    let guard: ProductGuardManifest = serde_json::from_str(raw_guard.trim_start_matches('\u{feff}'))
        .map_err(|e| format!("Invalid flint-product-guard.json: {e}"))?;

    if guard.product_id != FLINT_PRODUCT_ID
        || guard.data_namespace != FLINT_DATA_NAMESPACE
        || guard.binary_name != FLINT_BINARY_NAME
    {
        return Err(format!(
            "Product identity mismatch in staged update (productId={}, dataNamespace={}, binaryName={})",
            guard.product_id, guard.data_namespace, guard.binary_name
        ));
    }

    if !binary_contains_marker(&staged_exe, FLINT_BUNDLE_ID_MARKER)? {
        return Err(
            "Staged flint-desktop.exe failed Flint brand verification (missing MZ header or dev.yunmeng.flint marker)"
                .to_string(),
        );
    }

    let (actual_sha256, binary_bytes) = file_sha256_hex(&staged_exe)?;
    if let Some(expected_sha) = guard.binary_sha256.as_deref() {
        if !expected_sha.trim().is_empty()
            && !expected_sha.trim().eq_ignore_ascii_case(&actual_sha256)
        {
            return Err(format!(
                "Staged binary SHA-256 mismatch (expected {}, got {})",
                expected_sha.trim(),
                actual_sha256
            ));
        }
    }

    Ok(StagedUpdateInfo {
        stage_dir: stage_dir.to_string_lossy().to_string(),
        source: guard.source.unwrap_or_else(|| "local".to_string()),
        release_tag: guard.release_tag,
        source_revision: guard.source_revision,
        frontend_revision: guard.frontend_revision,
        binary_sha256: actual_sha256,
        binary_bytes,
        staged_at_utc: guard.staged_at_utc,
    })
}

fn select_windows_release(releases: Vec<GitHubRelease>) -> Option<RemoteReleaseInfo> {
    for rel in releases {
        if rel.draft {
            continue;
        }
        let zip_asset = rel.assets.iter().find(|asset| {
            let lower = asset.name.to_ascii_lowercase();
            lower.ends_with(".zip") && (lower.contains("win") || lower.contains("x64"))
        });
        let Some(asset) = zip_asset else {
            continue;
        };
        let checksums_url = rel
            .assets
            .iter()
            .find(|a| a.name.eq_ignore_ascii_case("SHA256SUMS.txt"))
            .map(|a| a.browser_download_url.clone());

        return Some(RemoteReleaseInfo {
            tag_name: rel.tag_name.clone(),
            name: rel
                .name
                .filter(|n| !n.trim().is_empty())
                .unwrap_or_else(|| rel.tag_name.clone()),
            body: rel.body.unwrap_or_default(),
            html_url: rel.html_url,
            published_at: rel.published_at,
            prerelease: rel.prerelease,
            asset_name: asset.name.clone(),
            asset_url: asset.browser_download_url.clone(),
            asset_size: asset.size,
            checksums_url,
        });
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PrereleaseToken {
    Numeric(u64),
    AlphaNumeric(String),
}

impl Ord for PrereleaseToken {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        match (self, other) {
            (Self::Numeric(a), Self::Numeric(b)) => a.cmp(b),
            (Self::Numeric(_), Self::AlphaNumeric(_)) => std::cmp::Ordering::Less,
            (Self::AlphaNumeric(_), Self::Numeric(_)) => std::cmp::Ordering::Greater,
            (Self::AlphaNumeric(a), Self::AlphaNumeric(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PrereleaseToken {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedReleaseTag {
    major: u64,
    minor: u64,
    patch: u64,
    prerelease: Vec<PrereleaseToken>,
}

impl ParsedReleaseTag {
    fn parse(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        let without_prefix = trimmed
            .strip_prefix('v')
            .or_else(|| trimmed.strip_prefix('V'))
            .unwrap_or(trimmed);
        let without_build = without_prefix.split('+').next()?.trim();
        let (core, pre_opt) = match without_build.split_once('-') {
            Some((core, pre)) => (core, Some(pre)),
            None => (without_build, None),
        };
        let mut core_parts = core.split('.');
        let major = core_parts.next()?.parse::<u64>().ok()?;
        let minor = core_parts.next()?.parse::<u64>().ok()?;
        let patch = core_parts.next()?.parse::<u64>().ok()?;
        if core_parts.next().is_some() {
            return None;
        }

        let prerelease = match pre_opt {
            Some(pre) if !pre.is_empty() => pre
                .split(['.', '-'])
                .filter(|part| !part.is_empty())
                .map(|part| match part.parse::<u64>() {
                    Ok(num) => PrereleaseToken::Numeric(num),
                    Err(_) => PrereleaseToken::AlphaNumeric(part.to_ascii_lowercase()),
                })
                .collect(),
            _ => Vec::new(),
        };

        Some(Self {
            major,
            minor,
            patch,
            prerelease,
        })
    }
}

impl Ord for ParsedReleaseTag {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(|| match (self.prerelease.is_empty(), other.prerelease.is_empty()) {
                (true, true) => std::cmp::Ordering::Equal,
                // Stable release (no prerelease) takes precedence over prereleases of the same core version.
                (true, false) => std::cmp::Ordering::Greater,
                (false, true) => std::cmp::Ordering::Less,
                (false, false) => self.prerelease.cmp(&other.prerelease),
            })
    }
}

impl PartialOrd for ParsedReleaseTag {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

fn is_remote_release_newer(
    installed_release_tag: Option<&str>,
    remote: &RemoteReleaseInfo,
) -> bool {
    let remote_tag = remote.tag_name.trim();
    match installed_release_tag.map(str::trim).filter(|s| !s.is_empty()) {
        Some(installed) => {
            if installed == remote_tag {
                return false;
            }
            match (
                ParsedReleaseTag::parse(installed),
                ParsedReleaseTag::parse(remote_tag),
            ) {
                (Some(installed_ver), Some(remote_ver)) => remote_ver > installed_ver,
                _ => true,
            }
        }
        None => true,
    }
}

fn parse_sha256_for_asset(checksums_text: &str, asset_name: &str) -> Option<String> {
    let cleaned = checksums_text.trim_start_matches('\u{feff}');
    for line in cleaned.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(hash) = parts.next() else {
            continue;
        };
        let Some(file_part) = parts.next() else {
            continue;
        };
        let candidate_name = file_part.trim_start_matches('*');
        if hash.len() == 64
            && hash.chars().all(|c| c.is_ascii_hexdigit())
            && candidate_name.eq_ignore_ascii_case(asset_name)
        {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

fn safe_relative_zip_path(raw: &str) -> Option<PathBuf> {
    let normalized = raw.replace('\\', "/");
    let path = Path::new(&normalized);
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    if out.as_os_str().is_empty() {
        None
    } else {
        Some(out)
    }
}

fn extract_portable_zip_to_stage(
    zip_path: &Path,
    stage_tmp: &Path,
    release_tag: &str,
) -> Result<StagedUpdateInfo, String> {
    if stage_tmp.exists() {
        fs::remove_dir_all(stage_tmp)
            .map_err(|e| format!("Failed to clean temp staging dir: {e}"))?;
    }
    let raw_extract = stage_tmp.with_extension("raw");
    if raw_extract.exists() {
        let _ = fs::remove_dir_all(&raw_extract);
    }
    fs::create_dir_all(&raw_extract)
        .map_err(|e| format!("Failed to create extract dir: {e}"))?;

    let file = File::open(zip_path)
        .map_err(|e| format!("Failed to open downloaded zip: {e}"))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|e| format!("Failed to read zip archive: {e}"))?;

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("Failed to read zip entry #{i}: {e}"))?;
        let Some(rel) = safe_relative_zip_path(entry.name()) else {
            return Err(format!("Unsafe path in update archive: {}", entry.name()));
        };
        let out_path = raw_extract.join(&rel);
        if entry.is_dir() {
            fs::create_dir_all(&out_path)
                .map_err(|e| format!("Failed to create dir {}: {e}", out_path.display()))?;
        } else {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("Failed to create parent dir: {e}"))?;
            }
            let mut out_file = File::create(&out_path)
                .map_err(|e| format!("Failed to extract {}: {e}", out_path.display()))?;
            std::io::copy(&mut entry, &mut out_file)
                .map_err(|e| format!("Failed writing {}: {e}", out_path.display()))?;
        }
    }

    // Support both flat archive (`flint-desktop.exe` at root) and single wrapper folder
    // (`Flint-Preview/flint-desktop.exe`).
    let payload_root = if raw_extract.join("flint-desktop.exe").is_file() {
        raw_extract.clone()
    } else {
        let mut subdirs = Vec::new();
        for entry in fs::read_dir(&raw_extract)
            .map_err(|e| format!("Failed reading extracted archive root: {e}"))?
        {
            let entry = entry.map_err(|e| format!("Dir entry error: {e}"))?;
            if entry.path().is_dir() && entry.path().join("flint-desktop.exe").is_file() {
                subdirs.push(entry.path());
            }
        }
        if subdirs.len() == 1 {
            subdirs.remove(0)
        } else {
            let _ = fs::remove_dir_all(&raw_extract);
            return Err(
                "Update archive does not contain flint-desktop.exe at root or in a single subfolder"
                    .to_string(),
            );
        }
    };

    fs::create_dir_all(stage_tmp)
        .map_err(|e| format!("Failed to create staging dir: {e}"))?;

    // Move or copy the extracted payload into stage_tmp
    copy_dir_recursive(&payload_root, stage_tmp)?;
    let _ = fs::remove_dir_all(&raw_extract);

    let staged_exe = stage_tmp.join("flint-desktop.exe");
    let (exe_sha256, _) = file_sha256_hex(&staged_exe)?;

    let frontend_revision = fs::read_to_string(
        stage_tmp
            .join("frontend")
            .join("dist")
            .join("frontend-revision.json"),
    )
    .ok()
    .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
    .and_then(|v| v.get("revision").and_then(|r| r.as_str()).map(ToString::to_string));

    let guard = ProductGuardManifest {
        product_id: FLINT_PRODUCT_ID.to_string(),
        data_namespace: FLINT_DATA_NAMESPACE.to_string(),
        binary_name: FLINT_BINARY_NAME.to_string(),
        bundle_id: Some("dev.yunmeng.flint".to_string()),
        source_revision: Some(release_tag.to_string()),
        frontend_revision,
        binary_sha256: Some(exe_sha256),
        staged_at_utc: Some(Utc::now().to_rfc3339()),
        release_tag: Some(release_tag.to_string()),
        source: Some("github".to_string()),
    };
    let guard_json = serde_json::to_string_pretty(&guard)
        .map_err(|e| format!("Failed serializing product guard: {e}"))?;
    fs::write(stage_tmp.join("flint-product-guard.json"), format!("{guard_json}\n"))
        .map_err(|e| format!("Failed writing flint-product-guard.json: {e}"))?;

    validate_staged_dir(stage_tmp)
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst)
        .map_err(|e| format!("Failed creating {}: {e}", dst.display()))?;
    for entry in fs::read_dir(src)
        .map_err(|e| format!("Failed reading {}: {e}", src.display()))?
    {
        let entry = entry.map_err(|e| format!("Dir entry error: {e}"))?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if src_path.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else {
            fs::copy(&src_path, &dst_path).map_err(|e| {
                format!(
                    "Failed copying {} to {}: {e}",
                    src_path.display(),
                    dst_path.display()
                )
            })?;
        }
    }
    Ok(())
}

fn build_status_snapshot(
    install_dir: &Path,
    state: &UpdaterRuntimeState,
) -> AppUpdateStatus {
    let (file_version, installed_release_tag, installed_git_head, installed_frontend_revision) =
        read_installed_version_info(install_dir);
    let current_version = file_version.unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
    let staged = inspect_staged_update(install_dir);
    let update_available = staged.is_some()
        || state
            .latest_release
            .as_ref()
            .is_some_and(|rel| is_remote_release_newer(installed_release_tag.as_deref(), rel));

    AppUpdateStatus {
        current_version,
        installed_release_tag,
        installed_git_head,
        installed_frontend_revision,
        install_dir: install_dir.to_string_lossy().to_string(),
        can_self_update: cfg!(target_os = "windows") && is_dir_writable(install_dir),
        repo: configured_repo(),
        staged,
        latest_release: state.latest_release.clone(),
        update_available,
        download: state.download.clone(),
        last_checked_at_utc: state.last_checked_at_utc.clone(),
    }
}

fn emit_progress(app: &AppHandle, progress: &DownloadProgressState) {
    let _ = crate::host_events::emit_host_event_or_tauri(app, PROGRESS_EVENT_NAME, progress);
}

fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(format!("Flint-Desktop/{}", env!("CARGO_PKG_VERSION")))
        .connect_timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| format!("Failed to construct HTTP client: {e}"))
}

fn resolve_releases_mirror_url(repo: &str) -> Option<String> {
    if let Ok(raw) = std::env::var("FLINT_UPDATE_RELEASES_MIRROR_URL") {
        let trimmed = raw.trim();
        return (!trimmed.is_empty()).then(|| trimmed.to_string());
    }
    repo.trim()
        .eq_ignore_ascii_case(DEFAULT_GITHUB_REPO)
        .then(|| DEFAULT_RELEASES_MIRROR_URL.to_string())
}

async fn fetch_releases_from_mirror(
    client: &reqwest::Client,
    mirror_url: &str,
    repo: &str,
) -> Result<Vec<GitHubRelease>, String> {
    let response = client
        .get(mirror_url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("Failed to contact update mirror: {e}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Update mirror returned HTTP {}",
            response.status().as_u16()
        ));
    }
    let envelope: MirrorReleasesEnvelope = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse update mirror response: {e}"))?;
    let releases: Vec<GitHubRelease> = envelope
        .releases
        .into_iter()
        .filter(|item| !item.tag.trim().is_empty())
        .map(|item| {
            let tag = item.tag.trim().to_string();
            let body = item.body.filter(|b| !b.trim().is_empty()).or_else(|| {
                (!item.highlights.is_empty()).then(|| {
                    item.highlights
                        .iter()
                        .map(|h| format!("- {}", h.trim()))
                        .collect::<Vec<_>>()
                        .join("\n")
                })
            });
            let html_url = item
                .html_url
                .filter(|u| !u.trim().is_empty())
                .unwrap_or_else(|| {
                    format!("https://github.com/{}/releases/tag/{}", repo.trim(), tag)
                });
            let assets = item
                .assets
                .into_iter()
                .map(|asset| {
                    let browser_download_url = asset
                        .github_url
                        .filter(|u| !u.trim().is_empty())
                        .unwrap_or_else(|| {
                            format!(
                                "https://github.com/{}/releases/download/{}/{}",
                                repo.trim(),
                                tag,
                                asset.name.trim()
                            )
                        });
                    GitHubReleaseAsset {
                        name: asset.name,
                        browser_download_url,
                        size: asset.size,
                    }
                })
                .collect();
            GitHubRelease {
                tag_name: tag,
                name: item.name,
                body,
                html_url,
                draft: false,
                prerelease: item.prerelease,
                published_at: item.published_at,
                assets,
            }
        })
        .collect();
    if releases.is_empty() {
        return Err("Update mirror returned no releases".to_string());
    }
    Ok(releases)
}

async fn fetch_latest_github_release(repo: &str) -> Result<Option<RemoteReleaseInfo>, String> {
    let client = build_http_client()?;
    if let Some(mirror_url) = resolve_releases_mirror_url(repo) {
        if let Ok(releases) = fetch_releases_from_mirror(&client, &mirror_url, repo).await {
            if let Some(selected) = select_windows_release(releases) {
                return Ok(Some(selected));
            }
        }
    }

    let url = format!("https://api.github.com/repos/{repo}/releases?per_page=15");
    let mut req = client
        .get(&url)
        .header("Accept", "application/vnd.github+json");
    if let Ok(token) = std::env::var("GITHUB_TOKEN").or_else(|_| std::env::var("GH_TOKEN")) {
        let trimmed = token.trim();
        if !trimmed.is_empty() {
            req = req.bearer_auth(trimmed);
        }
    }
    let response = req
        .send()
        .await
        .map_err(|e| format!("Failed to contact GitHub Releases API: {e}"))?;

    if !response.status().is_success() {
        let status = response.status();
        let remaining_zero = response
            .headers()
            .get("x-ratelimit-remaining")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            == Some("0");
        let body = response.text().await.unwrap_or_default();
        let body_lower = body.to_ascii_lowercase();
        if (status == reqwest::StatusCode::FORBIDDEN
            || status == reqwest::StatusCode::TOO_MANY_REQUESTS)
            && (remaining_zero
                || body_lower.contains("rate limit")
                || body_lower.contains("abuse detection"))
        {
            return Err(format!(
                "GitHub Releases API rate limit exceeded (HTTP {}) for {repo}. Normal app use is unaffected; try again later or download from https://leiyuyun.com",
                status.as_u16()
            ));
        }
        return Err(format!(
            "GitHub Releases API returned HTTP {}",
            status.as_u16()
        ));
    }

    let releases: Vec<GitHubRelease> = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse GitHub Releases response: {e}"))?;
    Ok(select_windows_release(releases))
}

#[tauri::command]
pub async fn app_update_get_status() -> Result<AppUpdateStatus, String> {
    let install_dir = resolve_install_dir()?;
    let state = updater_state().lock().await;
    Ok(build_status_snapshot(&install_dir, &state))
}

#[tauri::command]
pub async fn app_update_check() -> Result<AppUpdateStatus, String> {
    let install_dir = resolve_install_dir()?;
    let repo = configured_repo();
    let latest = fetch_latest_github_release(&repo).await?;

    let mut state = updater_state().lock().await;
    state.latest_release = latest;
    state.last_checked_at_utc = Some(Utc::now().to_rfc3339());
    Ok(build_status_snapshot(&install_dir, &state))
}

#[tauri::command]
pub async fn app_update_download(
    app: AppHandle,
    request: Option<DownloadAppUpdateRequest>,
) -> Result<AppUpdateStatus, String> {
    let install_dir = resolve_install_dir()?;
    if !is_dir_writable(&install_dir) {
        return Err(format!(
            "Install directory is not writable: {}",
            install_dir.display()
        ));
    }

    let requested_tag = request.and_then(|r| r.release_tag);
    let release = {
        let state = updater_state().lock().await;
        if let Some(in_flight) = &state.in_flight_tag {
            if requested_tag.as_deref().is_none()
                || requested_tag.as_deref() == Some(in_flight.as_str())
            {
                return Ok(build_status_snapshot(&install_dir, &state));
            }
        }
        state.latest_release.clone()
    };

    let release = match release {
        Some(rel)
            if requested_tag.as_deref().is_none()
                || requested_tag.as_deref() == Some(rel.tag_name.as_str()) =>
        {
            rel
        }
        _ => {
            let repo = configured_repo();
            let fetched = fetch_latest_github_release(&repo).await?;
            let mut state = updater_state().lock().await;
            state.latest_release = fetched.clone();
            state.last_checked_at_utc = Some(Utc::now().to_rfc3339());
            fetched.ok_or_else(|| "No Windows portable release found on GitHub".to_string())?
        }
    };

    {
        let mut state = updater_state().lock().await;
        if state.in_flight_tag.is_some() {
            return Ok(build_status_snapshot(&install_dir, &state));
        }
        state.in_flight_tag = Some(release.tag_name.clone());
        state.download = DownloadProgressState {
            phase: "downloading".to_string(),
            release_tag: Some(release.tag_name.clone()),
            downloaded_bytes: 0,
            total_bytes: if release.asset_size > 0 {
                Some(release.asset_size)
            } else {
                None
            },
            percent: Some(0),
            error: None,
        };
        emit_progress(&app, &state.download);
    }

    let result = download_verify_and_stage(&app, &install_dir, &release).await;

    let mut state = updater_state().lock().await;
    state.in_flight_tag = None;
    match result {
        Ok(_staged_info) => {
            state.download = DownloadProgressState {
                phase: "ready".to_string(),
                release_tag: Some(release.tag_name.clone()),
                downloaded_bytes: release.asset_size,
                total_bytes: Some(release.asset_size),
                percent: Some(100),
                error: None,
            };
            emit_progress(&app, &state.download);
            Ok(build_status_snapshot(&install_dir, &state))
        }
        Err(err) => {
            state.download = DownloadProgressState {
                phase: "error".to_string(),
                release_tag: Some(release.tag_name.clone()),
                downloaded_bytes: state.download.downloaded_bytes,
                total_bytes: state.download.total_bytes,
                percent: state.download.percent,
                error: Some(err.clone()),
            };
            emit_progress(&app, &state.download);
            Err(err)
        }
    }
}

async fn download_verify_and_stage(
    app: &AppHandle,
    install_dir: &Path,
    release: &RemoteReleaseInfo,
) -> Result<StagedUpdateInfo, String> {
    let client = build_http_client()?;

    // Download optional SHA256SUMS.txt first so we can fail fast if malformed
    let expected_sha256 = if let Some(checksums_url) = release.checksums_url.as_deref() {
        let resp = client
            .get(checksums_url)
            .send()
            .await
            .map_err(|e| format!("Failed to fetch SHA256SUMS.txt: {e}"))?;
        if resp.status().is_success() {
            let text = resp
                .text()
                .await
                .map_err(|e| format!("Failed to read SHA256SUMS.txt: {e}"))?;
            parse_sha256_for_asset(&text, &release.asset_name)
        } else {
            None
        }
    } else {
        None
    };

    let temp_zip = install_dir.join(format!("_flint-update-{}.zip.part", std::process::id()));
    let response = client
        .get(&release.asset_url)
        .send()
        .await
        .map_err(|e| format!("Failed to download update archive: {e}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Update download failed with HTTP {}",
            response.status().as_u16()
        ));
    }

    let total_bytes = response
        .content_length()
        .or_else(|| (release.asset_size > 0).then_some(release.asset_size));
    let mut out_file = File::create(&temp_zip)
        .map_err(|e| format!("Failed to create temporary zip file: {e}"))?;
    let mut hasher = Sha256::new();
    let mut downloaded = 0u64;
    let mut last_percent = 0u8;
    let mut stream = response.bytes_stream();

    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|e| {
            let _ = fs::remove_file(&temp_zip);
            format!("Download stream interrupted: {e}")
        })?;
        out_file.write_all(&chunk).map_err(|e| {
            let _ = fs::remove_file(&temp_zip);
            format!("Failed writing downloaded archive: {e}")
        })?;
        hasher.update(&chunk);
        downloaded += chunk.len() as u64;

        let percent = total_bytes
            .filter(|t| *t > 0)
            .map(|t| ((downloaded.saturating_mul(100)) / t).min(100) as u8);
        if percent.unwrap_or(0) >= last_percent.saturating_add(2) || downloaded == total_bytes.unwrap_or(0) {
            last_percent = percent.unwrap_or(last_percent);
            let mut state = updater_state().lock().await;
            state.download.downloaded_bytes = downloaded;
            state.download.total_bytes = total_bytes;
            state.download.percent = percent;
            emit_progress(app, &state.download);
        }
    }
    drop(out_file);

    {
        let mut state = updater_state().lock().await;
        state.download.phase = "verifying".to_string();
        state.download.downloaded_bytes = downloaded;
        state.download.percent = Some(100);
        emit_progress(app, &state.download);
    }

    let actual_zip_sha256 = format!("{:x}", hasher.finalize());
    if let Some(expected) = expected_sha256 {
        if !actual_zip_sha256.eq_ignore_ascii_case(&expected) {
            let _ = fs::remove_file(&temp_zip);
            return Err(format!(
                "Downloaded archive SHA-256 verification failed (expected {expected}, got {actual_zip_sha256})"
            ));
        }
    }

    {
        let mut state = updater_state().lock().await;
        state.download.phase = "extracting".to_string();
        emit_progress(app, &state.download);
    }

    let stage_tmp = install_dir.join("_staged-update.tmp");
    let stage_dir = install_dir.join("_staged-update");
    let extract_res = tokio::task::spawn_blocking({
        let temp_zip = temp_zip.clone();
        let stage_tmp = stage_tmp.clone();
        let tag = release.tag_name.clone();
        move || extract_portable_zip_to_stage(&temp_zip, &stage_tmp, &tag)
    })
    .await
    .map_err(|e| format!("Extraction task panicked: {e}"))?;

    let _ = fs::remove_file(&temp_zip);
    let mut staged_info = match extract_res {
        Ok(info) => info,
        Err(err) => {
            let _ = fs::remove_dir_all(&stage_tmp);
            return Err(err);
        }
    };

    if stage_dir.exists() {
        fs::remove_dir_all(&stage_dir)
            .map_err(|e| format!("Failed to replace existing _staged-update: {e}"))?;
    }
    fs::rename(&stage_tmp, &stage_dir)
        .map_err(|e| format!("Failed to finalize _staged-update directory: {e}"))?;
    staged_info.stage_dir = stage_dir.to_string_lossy().to_string();
    Ok(staged_info)
}

#[tauri::command]
pub async fn app_update_discard_staged() -> Result<AppUpdateStatus, String> {
    let install_dir = resolve_install_dir()?;
    let stage_dir = install_dir.join("_staged-update");
    if stage_dir.exists() {
        fs::remove_dir_all(&stage_dir)
            .map_err(|e| format!("Failed to remove _staged-update: {e}"))?;
    }
    let mut state = updater_state().lock().await;
    if state.in_flight_tag.is_none() {
        state.download = DownloadProgressState::default();
    }
    Ok(build_status_snapshot(&install_dir, &state))
}

#[cfg(target_os = "windows")]
fn build_windows_swap_script() -> &'static str {
    r#"param(
    [Parameter(Mandatory = $true)][int]$TargetPid,
    [Parameter(Mandatory = $true)][string]$BaseDir
)

$ErrorActionPreference = "Stop"
$stageDir  = Join-Path $BaseDir "_staged-update"
$stagedExe = Join-Path $stageDir "flint-desktop.exe"
$stagedWeb = Join-Path $stageDir "frontend\dist"
$guardPath = Join-Path $stageDir "flint-product-guard.json"
$logPath   = Join-Path $BaseDir "_inapp-update.log"

function Write-Log([string]$msg) {
    $ts = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    Add-Content -Path $logPath -Value "[$ts] $msg" -Encoding UTF8 -ErrorAction SilentlyContinue
}

try {
    Write-Log "Waiting for Flint PID $TargetPid to exit..."
    $deadline = (Get-Date).AddSeconds(30)
    while ((Get-Date) -lt $deadline) {
        $proc = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
        if (-not $proc) { break }
        Start-Sleep -Milliseconds 300
    }
    # Give file handles a short grace window to release
    Start-Sleep -Milliseconds 500

    if (-not (Test-Path $stagedExe) -or -not (Test-Path $stagedWeb) -or -not (Test-Path $guardPath)) {
        throw "Staged update files missing in $stageDir"
    }

    $guard = Get-Content $guardPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($guard.productId -ne "flint" -or $guard.dataNamespace -ne "flint" -or $guard.binaryName -ne "flint-desktop") {
        throw "Product guard mismatch"
    }

    Write-Log "Backing up current build to _rollback-backup..."
    $backupDir = Join-Path $BaseDir "_rollback-backup"
    $backupWeb = Join-Path $backupDir "frontend\dist"
    New-Item -ItemType Directory -Force -Path $backupWeb | Out-Null
    $currentExe = Join-Path $BaseDir "flint-desktop.exe"
    $currentWeb = Join-Path $BaseDir "frontend\dist"
    if (Test-Path $currentExe) {
        Copy-Item -Path $currentExe -Destination (Join-Path $backupDir "flint-desktop.exe") -Force
    }
    if (Test-Path $currentWeb) {
        & robocopy $currentWeb $backupWeb /MIR /NFL /NDL /NJH /NJS /NC /NS | Out-Null
        if ($LASTEXITCODE -ge 8) { throw "Backup robocopy failed ($LASTEXITCODE)" }
    }

    Write-Log "Swapping flint-desktop.exe and frontend\dist..."
    $copiedExe = $false
    for ($attempt = 1; $attempt -le 6; $attempt++) {
        try {
            Copy-Item -Path $stagedExe -Destination $currentExe -Force
            $copiedExe = $true
            break
        } catch {
            if ($attempt -eq 6) { throw }
            Write-Log "Retry swapping flint-desktop.exe ($attempt/6): $($_.Exception.Message)"
            Start-Sleep -Milliseconds 500
        }
    }
    if (-not $copiedExe) { throw "Failed to swap flint-desktop.exe" }
    New-Item -ItemType Directory -Force -Path $currentWeb | Out-Null
    & robocopy $stagedWeb $currentWeb /MIR /NFL /NDL /NJH /NJS /NC /NS | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "Update robocopy failed ($LASTEXITCODE)" }

    # Copy optional portable extras if present in staged package
    foreach ($extra in @("version.json", "THIRD_PARTY_NOTICES.md")) {
        $srcExtra = Join-Path $stageDir $extra
        if (Test-Path $srcExtra) {
            Copy-Item -Path $srcExtra -Destination (Join-Path $BaseDir $extra) -Force -ErrorAction SilentlyContinue
        }
    }

    # Persist releaseTag & binary metadata into version.json so the restarted app knows its exact tag
    $versionPath = Join-Path $BaseDir "version.json"
    $versionObj = @{}
    if (Test-Path $versionPath) {
        try {
            $parsed = Get-Content $versionPath -Raw -Encoding UTF8 | ConvertFrom-Json
            foreach ($p in $parsed.PSObject.Properties) {
                $versionObj[$p.Name] = $p.Value
            }
        } catch {}
    }
    $versionObj["product"] = "Flint Desktop Preview"
    if ($guard.releaseTag) { $versionObj["releaseTag"] = $guard.releaseTag }
    if ($guard.sourceRevision) { $versionObj["gitHead"] = $guard.sourceRevision }
    if ($guard.binarySha256) { $versionObj["exeSha256"] = $guard.binarySha256 }
    $revManifestPath = Join-Path $currentWeb "frontend-revision.json"
    if (Test-Path $revManifestPath) {
        try {
            $versionObj["frontendRevision"] = Get-Content $revManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
        } catch {
            if ($guard.frontendRevision) { $versionObj["frontendRevision"] = $guard.frontendRevision }
        }
    } elseif ($guard.frontendRevision) {
        $versionObj["frontendRevision"] = $guard.frontendRevision
    }
    $versionObj["updatedAtUtc"] = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($versionPath, (($versionObj | ConvertTo-Json -Depth 6) + "`n"), $utf8NoBom)

    Write-Log "Cleaning _staged-update..."
    Remove-Item -Path $stageDir -Recurse -Force -ErrorAction SilentlyContinue

    Write-Log "Relaunching Flint..."
    $typoLauncher = Join-Path $BaseDir "my-typography\apply-and-launch.ps1"
    if (Test-Path $typoLauncher) {
        Start-Process -FilePath "powershell.exe" -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", $typoLauncher) -WorkingDirectory $BaseDir -WindowStyle Hidden
    } else {
        Start-Process -FilePath $currentExe -WorkingDirectory $BaseDir
    }
    Write-Log "Update applied successfully."
} catch {
    Write-Log "ERROR: $($_.Exception.Message)"
    exit 1
} finally {
    Remove-Item -Path $PSCommandPath -Force -ErrorAction SilentlyContinue
}
"#
}

#[tauri::command]
pub async fn app_update_apply_and_restart(app: AppHandle) -> Result<(), String> {
    let install_dir = resolve_install_dir()?;
    let stage_dir = install_dir.join("_staged-update");
    validate_staged_dir(&stage_dir)?;

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Stdio;
        // Win32 forbids combining CREATE_NO_WINDOW with DETACHED_PROCESS; use
        // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP with null stdio instead so
        // PowerShell actually boots and survives Flint exiting.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

        let script_path = install_dir.join(format!("_apply-inapp-update-{}.ps1", std::process::id()));
        fs::write(&script_path, build_windows_swap_script())
            .map_err(|e| format!("Failed to write update helper script: {e}"))?;

        let pid = std::process::id().to_string();
        let base_dir_str = install_dir.to_string_lossy().to_string();

        if let Err(e) = std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-WindowStyle",
                "Hidden",
                "-File",
                &script_path.to_string_lossy(),
                "-TargetPid",
                &pid,
                "-BaseDir",
                &base_dir_str,
            ])
            .current_dir(&install_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP)
            .spawn()
        {
            let _ = fs::remove_file(&script_path);
            return Err(format!("Failed to launch update applier: {e}"));
        }

        // Give the helper process a moment to start cleanly, then exit Flint so files unlock.
        let app_for_exit = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(400)).await;
            app_for_exit.exit(0);
        });
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        Err("In-app portable restart swap is currently supported on Windows builds only".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zip::write::SimpleFileOptions;

    fn make_fake_flint_exe_bytes() -> Vec<u8> {
        let mut bytes = b"MZ\x90\x00fake-pe-header-".to_vec();
        bytes.extend_from_slice(FLINT_BUNDLE_ID_MARKER);
        bytes.extend_from_slice(b"-tail");
        bytes
    }

    #[test]
    fn parses_sha256sums_with_bom_and_star_prefix() {
        let content = "\u{feff}0af52f1fd5c7c78461ea3c225e4fa0f820440dca960aba6f0d232092624edda9  *Flint-Preview-win-x64-20261205.zip\n";
        let hash = parse_sha256_for_asset(content, "flint-preview-win-x64-20261205.zip");
        assert_eq!(
            hash.as_deref(),
            Some("0af52f1fd5c7c78461ea3c225e4fa0f820440dca960aba6f0d232092624edda9")
        );
    }

    #[test]
    fn rejects_path_traversal_in_zip_entries() {
        assert!(safe_relative_zip_path("../evil.exe").is_none());
        assert!(safe_relative_zip_path("/abs/evil.exe").is_none());
        assert_eq!(
            safe_relative_zip_path("Flint-Preview\\flint-desktop.exe"),
            Some(PathBuf::from("Flint-Preview").join("flint-desktop.exe"))
        );
    }

    #[test]
    fn extracts_single_wrapper_folder_zip_and_validates_brand_guard() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let zip_path = tmp.path().join("Flint-Preview-win-x64-test.zip");
        {
            let file = File::create(&zip_path).expect("create zip");
            let mut writer = zip::ZipWriter::new(file);
            let opts = SimpleFileOptions::default();
            writer
                .start_file("Flint-Preview/flint-desktop.exe", opts)
                .unwrap();
            writer.write_all(&make_fake_flint_exe_bytes()).unwrap();
            writer
                .start_file("Flint-Preview/frontend/dist/index.html", opts)
                .unwrap();
            writer.write_all(b"<!doctype html><html></html>").unwrap();
            writer
                .start_file("Flint-Preview/frontend/dist/frontend-revision.json", opts)
                .unwrap();
            writer
                .write_all(br#"{"revision":"bundled-abc123"}"#)
                .unwrap();
            writer.finish().unwrap();
        }

        let stage_tmp = tmp.path().join("_staged-update.tmp");
        let info = extract_portable_zip_to_stage(&zip_path, &stage_tmp, "v1.0.12-preview.20261206")
            .expect("extract should succeed");
        assert_eq!(info.source, "github");
        assert_eq!(
            info.release_tag.as_deref(),
            Some("v1.0.12-preview.20261206")
        );
        assert_eq!(info.frontend_revision.as_deref(), Some("bundled-abc123"));
        assert!(stage_tmp.join("flint-product-guard.json").is_file());
    }

    #[test]
    fn rejects_staged_binary_missing_flint_brand_marker() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let stage = tmp.path().join("_staged-update");
        fs::create_dir_all(stage.join("frontend/dist")).unwrap();
        fs::write(stage.join("flint-desktop.exe"), b"MZ-unbranded-binary").unwrap();
        fs::write(stage.join("frontend/dist/index.html"), b"<html></html>").unwrap();
        fs::write(
            stage.join("flint-product-guard.json"),
            r#"{"productId":"flint","dataNamespace":"flint","binaryName":"flint-desktop"}"#,
        )
        .unwrap();

        let err = validate_staged_dir(&stage).expect_err("should reject unbranded exe");
        assert!(err.contains("brand verification"));
    }

    #[test]
    fn selects_newest_non_draft_windows_prerelease() {
        let releases = vec![
            GitHubRelease {
                tag_name: "v1.0.13-draft".into(),
                name: Some("Draft".into()),
                body: None,
                html_url: "https://example.com/draft".into(),
                draft: true,
                prerelease: true,
                published_at: None,
                assets: vec![GitHubReleaseAsset {
                    name: "Flint-Preview-win-x64-draft.zip".into(),
                    browser_download_url: "https://example.com/draft.zip".into(),
                    size: 100,
                }],
            },
            GitHubRelease {
                tag_name: "v1.0.12-preview.20261206".into(),
                name: Some("Flint Preview".into()),
                body: Some("notes".into()),
                html_url: "https://example.com/rel".into(),
                draft: false,
                prerelease: true,
                published_at: Some("2026-12-06T00:00:00Z".into()),
                assets: vec![
                    GitHubReleaseAsset {
                        name: "Flint-Preview-win-x64-20261206.zip".into(),
                        browser_download_url: "https://example.com/rel.zip".into(),
                        size: 2048,
                    },
                    GitHubReleaseAsset {
                        name: "SHA256SUMS.txt".into(),
                        browser_download_url: "https://example.com/SHA256SUMS.txt".into(),
                        size: 120,
                    },
                ],
            },
        ];
        let selected = select_windows_release(releases).expect("should select windows release");
        assert_eq!(selected.tag_name, "v1.0.12-preview.20261206");
        assert_eq!(
            selected.checksums_url.as_deref(),
            Some("https://example.com/SHA256SUMS.txt")
        );
    }

    #[test]
    fn reads_installed_version_json_with_utf8_bom() {
        let tmp = tempfile::tempdir().expect("tempdir");
        fs::write(
            tmp.path().join("version.json"),
            "\u{feff}{\"version\":\"1.0.12\",\"releaseTag\":\"v1.0.12-preview.20261205-2\",\"gitHead\":\"f729ce831\"}\n",
        )
        .unwrap();
        let (ver, tag, head, _) = read_installed_version_info(tmp.path());
        assert_eq!(ver.as_deref(), Some("1.0.12"));
        assert_eq!(tag.as_deref(), Some("v1.0.12-preview.20261205-2"));
        assert_eq!(head.as_deref(), Some("f729ce831"));
    }

    #[test]
    fn compares_release_tags_by_version_and_preview_sequence() {
        let make_remote = |tag: &str| RemoteReleaseInfo {
            tag_name: tag.to_string(),
            name: tag.to_string(),
            body: String::new(),
            html_url: "https://example.com/release".to_string(),
            published_at: None,
            prerelease: tag.contains('-'),
            asset_name: "Flint-Preview-win-x64.zip".to_string(),
            asset_url: "https://example.com/release.zip".to_string(),
            asset_size: 1024,
            checksums_url: None,
        };

        // Newer local preview must NOT treat older GitHub preview as an update
        assert!(!is_remote_release_newer(
            Some("v1.0.12-preview.20261206-1"),
            &make_remote("v1.0.12-preview.20261205-4"),
        ));
        // Equal tags are not updates
        assert!(!is_remote_release_newer(
            Some("v1.0.12-preview.20261206-1"),
            &make_remote("v1.0.12-preview.20261206-1"),
        ));
        // Numeric sequence comparison (10 > 4)
        assert!(is_remote_release_newer(
            Some("v1.0.12-preview.20261205-4"),
            &make_remote("v1.0.12-preview.20261205-10"),
        ));
        assert!(!is_remote_release_newer(
            Some("v1.0.12-preview.20261205-10"),
            &make_remote("v1.0.12-preview.20261205-4"),
        ));
        // Later preview date is newer
        assert!(is_remote_release_newer(
            Some("v1.0.12-preview.20261205-4"),
            &make_remote("v1.0.12-preview.20261206-1"),
        ));
        // Stable release beats prerelease of the same core version, and not vice versa
        assert!(is_remote_release_newer(
            Some("v1.0.12-preview.20261206-1"),
            &make_remote("v1.0.12"),
        ));
        assert!(!is_remote_release_newer(
            Some("v1.0.12"),
            &make_remote("v1.0.12-preview.20261206-1"),
        ));
        // Higher core version wins even when prerelease date is earlier
        assert!(is_remote_release_newer(
            Some("v1.0.12-preview.20261206-1"),
            &make_remote("v1.0.13-preview.20261201-1"),
        ));
        // Missing installed tag still treats remote release as available
        assert!(is_remote_release_newer(
            None,
            &make_remote("v1.0.12-preview.20261205-4"),
        ));
    }
}

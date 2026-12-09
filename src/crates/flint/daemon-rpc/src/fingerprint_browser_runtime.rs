//! Managed desktop runtime for `adryfish/fingerprint-chromium` inside `flint-daemon`.
//!
//! Zero-Tauri equivalent of `src/apps/desktop/src/fingerprint_browser_runtime.rs`,
//! sharing domain types, CLI flag builders, and canonical persistence helpers from
//! `openbitfun_core::service::fingerprint_browser`:
//! - Managed kernel manifest: `<user_data_dir>/runtimes/fingerprint-chromium/active.json`
//! - Isolated profiles store: `<user_data_dir>/fingerprint-browser/profiles.json`
//! - Profile user data dirs:  `<user_data_dir>/fingerprint-browser/profiles/<profile_id>`
//! - Settings in `app.json`:  `ai.fingerprint_browser`

use std::collections::{HashMap, VecDeque};
use std::io::Write;
use std::net::TcpListener;
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use log::{info, warn};
use openbitfun_core::service::config::types::FingerprintBrowserConfig;
use openbitfun_core::service::fingerprint_browser::{
    build_chromium_launch_args, build_slipwing_browser_env, load_active_manifest,
    remove_active_manifest, resolve_effective_executable_with_bundled, resolve_profiles_root,
    resolve_runtime_root, save_active_manifest, FingerprintBrowserDownloadProgress,
    FingerprintBrowserStatus, FingerprintProfile, FingerprintProfileStore,
    FingerprintProfileUpsert, KernelManifest, KernelSource, LaunchMode, RunningBrowserInstance,
    DEFAULT_FINGERPRINT_PROFILE_ID,
};
use openbitfun_core::service::remote_connect::ensure_rustls_crypto_provider;
use openbitfun_core::util::process_manager;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::ConfigStore;
use crate::DaemonEventBus;

pub const FINGERPRINT_BROWSER_PROGRESS_EVENT: &str = "fingerprint-browser:download-progress";
const GITHUB_RELEASES_API: &str =
    "https://api.github.com/repos/adryfish/fingerprint-chromium/releases?per_page=10";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewTargetInfo {
    pub profile_id: String,
    pub cdp_port: u16,
    pub cdp_url: String,
    pub target_id: String,
    pub page_ws_url: String,
    pub url: String,
    pub title: String,
}

struct ManagedChild {
    child: Child,
    info: RunningBrowserInstance,
}

struct InstallGuard(Arc<AtomicBool>);

impl Drop for InstallGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// Host-agnostic runtime managing the `fingerprint-chromium` kernel, profiles,
/// live CDP/login browser processes, and Slipwing environment injection.
pub struct DaemonFingerprintBrowserRuntime {
    user_data_dir: PathBuf,
    config_store: Arc<ConfigStore>,
    instances: StdMutex<HashMap<String, ManagedChild>>,
    installing: Arc<AtomicBool>,
}

impl Drop for DaemonFingerprintBrowserRuntime {
    fn drop(&mut self) {
        self.stop_all();
    }
}

impl DaemonFingerprintBrowserRuntime {
    pub fn new(user_data_dir: PathBuf, config_store: Arc<ConfigStore>) -> Self {
        Self {
            user_data_dir,
            config_store,
            instances: StdMutex::new(HashMap::new()),
            installing: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn user_data_dir(&self) -> &Path {
        &self.user_data_dir
    }

    pub fn runtime_dir(&self) -> PathBuf {
        resolve_runtime_root(&self.user_data_dir)
    }

    pub fn profiles_dir(&self) -> PathBuf {
        resolve_profiles_root(&self.user_data_dir)
    }

    pub fn profile_store(&self) -> FingerprintProfileStore {
        FingerprintProfileStore::new(self.user_data_dir.clone())
    }

    pub fn is_installing(&self) -> bool {
        self.installing.load(Ordering::SeqCst)
    }

    pub async fn load_config(&self) -> FingerprintBrowserConfig {
        match self
            .config_store
            .get_path(Some("ai.fingerprint_browser"))
            .await
        {
            Ok(val) => parse_fingerprint_browser_config(&val),
            Err(_) => FingerprintBrowserConfig::default(),
        }
    }

    pub async fn save_config(
        &self,
        cfg: &FingerprintBrowserConfig,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        let value = serde_json::to_value(cfg)
            .map_err(|e| format!("Failed to serialize ai.fingerprint_browser config: {e}"))?;
        self.config_store
            .set_path("ai.fingerprint_browser", value, events)
            .await
    }

    fn resolve_effective_kernel(
        &self,
        custom_executable_path: Option<&str>,
    ) -> Option<(PathBuf, KernelSource, Option<String>)> {
        if let Some(found) = resolve_effective_executable_with_bundled(
            &self.user_data_dir,
            custom_executable_path,
            resolve_bundled_executable(),
        ) {
            return Some(found);
        }

        // Graceful read-only fallback for earlier Electron preview builds that
        // saved a locally imported executable path in `data/fingerprint-browser/state.json`.
        load_legacy_state_executable(&self.user_data_dir)
    }

    pub fn prune_and_list_running(&self) -> Vec<RunningBrowserInstance> {
        let Ok(mut map) = self.instances.lock() else {
            return Vec::new();
        };
        map.retain(|_, managed| match managed.child.try_wait() {
            Ok(Some(_)) => false,
            Ok(None) => true,
            Err(_) => false,
        });
        let mut list: Vec<_> = map.values().map(|m| m.info.clone()).collect();
        list.sort_by(|a, b| a.profile_id.cmp(&b.profile_id));
        list
    }

    pub fn stop_profile(&self, profile_id: &str) -> Result<bool, String> {
        let mut map = self
            .instances
            .lock()
            .map_err(|_| "Fingerprint browser runtime lock poisoned".to_string())?;
        let Some(mut managed) = map.remove(profile_id) else {
            return Ok(false);
        };
        let _ = managed.child.kill();
        let _ = managed.child.wait();
        info!(
            "Stopped fingerprint browser profile '{}' (pid {})",
            profile_id, managed.info.pid
        );
        Ok(true)
    }

    pub fn stop_all(&self) {
        let Ok(mut map) = self.instances.lock() else {
            return;
        };
        for (profile_id, mut managed) in map.drain() {
            let _ = managed.child.kill();
            let _ = managed.child.wait();
            info!(
                "Stopped fingerprint browser profile '{}' on shutdown (pid {})",
                profile_id, managed.info.pid
            );
        }
    }

    #[cfg(test)]
    pub(crate) fn insert_running_child_for_test(
        &self,
        profile_id: String,
        info: RunningBrowserInstance,
        child: Child,
    ) {
        if let Ok(mut map) = self.instances.lock() {
            map.insert(profile_id, ManagedChild { child, info });
        }
    }

    /// Computes Slipwing / `agent-browser` environment variables when the
    /// fingerprint browser kernel is enabled, installed, and opted in for Slipwing.
    pub async fn resolve_slipwing_env(&self) -> Vec<(String, String)> {
        let cfg = self.load_config().await;
        if !cfg.enabled || !cfg.use_with_slipwing {
            return Vec::new();
        }
        let Some((executable, _, _)) =
            self.resolve_effective_kernel(cfg.custom_executable_path.as_deref())
        else {
            return Vec::new();
        };
        let store = self.profile_store();
        let Ok(profile) = store.resolve_default_profile(&cfg.default_profile_id) else {
            return Vec::new();
        };
        build_slipwing_browser_env(&executable, &profile)
    }

    pub async fn get_status(
        &self,
        error: Option<String>,
    ) -> Result<FingerprintBrowserStatus, String> {
        let cfg = self.load_config().await;
        let runtime_dir = self.runtime_dir();
        let profiles_dir = self.profiles_dir();
        let store = self.profile_store();
        let profiles = tokio::task::spawn_blocking(move || store.ensure_default_and_list())
            .await
            .map_err(|e| format!("Failed to join fingerprint profiles task: {e}"))??;

        let effective = self.resolve_effective_kernel(cfg.custom_executable_path.as_deref());
        let installed = effective.is_some();
        let (executable_path, kernel_source, kernel_version) = match effective {
            Some((exe, src, ver)) => (Some(exe.to_string_lossy().to_string()), Some(src), ver),
            None => (None, None, None),
        };

        let slipwing_injected = installed && cfg.enabled && cfg.use_with_slipwing;
        let running_instances = self.prune_and_list_running();

        let default_profile_id = if profiles.iter().any(|p| p.id == cfg.default_profile_id) {
            cfg.default_profile_id
        } else {
            DEFAULT_FINGERPRINT_PROFILE_ID.to_string()
        };

        Ok(FingerprintBrowserStatus {
            enabled: cfg.enabled,
            use_with_slipwing: cfg.use_with_slipwing,
            installed,
            kernel_source,
            kernel_version,
            executable_path,
            custom_executable_path: cfg.custom_executable_path,
            download_mirror_prefix: cfg.download_mirror_prefix,
            runtime_dir: runtime_dir.to_string_lossy().to_string(),
            profiles_dir: profiles_dir.to_string_lossy().to_string(),
            default_profile_id,
            slipwing_injected,
            installing: self.is_installing(),
            profiles,
            running_instances,
            error,
        })
    }

    pub async fn upsert_profile(
        &self,
        input: FingerprintProfileUpsert,
    ) -> Result<FingerprintProfile, String> {
        let store = self.profile_store();
        tokio::task::spawn_blocking(move || store.upsert_profile(input))
            .await
            .map_err(|e| format!("Failed to join upsert profile task: {e}"))?
    }

    pub async fn delete_profile(
        &self,
        profile_id: &str,
        remove_data_dir: bool,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        let _ = self.stop_profile(profile_id);
        let store = self.profile_store();
        let id_owned = profile_id.to_string();
        tokio::task::spawn_blocking(move || store.delete_profile(&id_owned, remove_data_dir))
            .await
            .map_err(|e| format!("Failed to join delete profile task: {e}"))??;

        let mut cfg = self.load_config().await;
        if cfg.default_profile_id == profile_id {
            cfg.default_profile_id = DEFAULT_FINGERPRINT_PROFILE_ID.to_string();
            self.save_config(&cfg, events).await?;
        }
        Ok(())
    }

    pub async fn set_default_profile(
        &self,
        profile_id: &str,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        let store = self.profile_store();
        let id_owned = profile_id.to_string();
        let exists = tokio::task::spawn_blocking(move || store.get_profile(&id_owned))
            .await
            .map_err(|e| format!("Failed to join profile lookup task: {e}"))??
            .is_some();
        if !exists {
            return Err(format!("Fingerprint profile not found: {profile_id}"));
        }
        let mut cfg = self.load_config().await;
        cfg.default_profile_id = profile_id.to_string();
        self.save_config(&cfg, events).await
    }

    pub async fn update_settings(
        &self,
        enabled: Option<bool>,
        use_with_slipwing: Option<bool>,
        download_mirror_prefix: Option<Option<String>>,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        let mut cfg = self.load_config().await;
        if let Some(v) = enabled {
            cfg.enabled = v;
        }
        if let Some(v) = use_with_slipwing {
            cfg.use_with_slipwing = v;
        }
        if let Some(mirror_opt) = download_mirror_prefix {
            cfg.download_mirror_prefix = mirror_opt
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
        }
        self.save_config(&cfg, events).await
    }

    pub async fn import_local_executable(
        &self,
        raw_path: &str,
        events: &DaemonEventBus,
    ) -> Result<String, String> {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            return Err("Local executable path cannot be empty".to_string());
        }
        let resolved = find_chromium_executable(Path::new(trimmed)).ok_or_else(|| {
            format!(
                "Could not find Chromium executable (`chrome.exe` / `chrome`) at: {trimmed}"
            )
        })?;
        let canonical = dunce::canonicalize(&resolved).unwrap_or(resolved);
        let canonical_str = canonical.to_string_lossy().to_string();

        let mut cfg = self.load_config().await;
        cfg.custom_executable_path = Some(canonical_str.clone());
        cfg.enabled = true;
        self.save_config(&cfg, events).await?;

        info!(
            "Imported local fingerprint Chromium executable: {}",
            canonical_str
        );
        Ok(canonical_str)
    }

    pub async fn uninstall_kernel(
        &self,
        clear_custom_path: bool,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        self.stop_all();

        let user_data_dir = self.user_data_dir.clone();
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            if let Some(manifest) = load_active_manifest(&user_data_dir) {
                let install_dir = PathBuf::from(&manifest.install_dir);
                let runtime_root = resolve_runtime_root(&user_data_dir);
                if install_dir.starts_with(&runtime_root) && install_dir.exists() {
                    let _ = std::fs::remove_dir_all(&install_dir);
                }
            }
            remove_active_manifest(&user_data_dir)?;
            if clear_custom_path {
                let legacy_state = resolve_profiles_root(&user_data_dir).join("state.json");
                if legacy_state.is_file() {
                    let _ = std::fs::remove_file(&legacy_state);
                }
            }
            Ok(())
        })
        .await
        .map_err(|e| format!("Failed to join uninstall task: {e}"))??;

        let mut cfg = self.load_config().await;
        if clear_custom_path {
            cfg.custom_executable_path = None;
        }
        let still_has_exe = self
            .resolve_effective_kernel(cfg.custom_executable_path.as_deref())
            .is_some();
        if !still_has_exe {
            cfg.enabled = false;
            cfg.auto_install_on_startup = false;
        }
        self.save_config(&cfg, events).await?;

        info!("Uninstalled managed fingerprint Chromium kernel");
        Ok(())
    }

    pub async fn install_latest_kernel(
        &self,
        events: &DaemonEventBus,
        mirror_override: Option<String>,
    ) -> Result<KernelManifest, String> {
        if self
            .installing
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err("Fingerprint Chromium installation is already in progress".to_string());
        }
        let _guard = InstallGuard(Arc::clone(&self.installing));

        ensure_rustls_crypto_provider();

        let cfg = self.load_config().await;
        let mirror = mirror_override
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(cfg.download_mirror_prefix.as_deref())
            .map(str::to_string);

        emit_progress(
            events,
            FingerprintBrowserDownloadProgress {
                phase: "resolving".to_string(),
                version: None,
                downloaded_bytes: 0,
                total_bytes: None,
                percent: None,
                message: Some("正在查询 adryfish/fingerprint-chromium 最新版本...".to_string()),
            },
        );

        let client = reqwest::Client::builder()
            .user_agent("flint-desktop-fingerprint-browser/1.0")
            .connect_timeout(Duration::from_secs(20))
            .build()
            .map_err(|e| format!("Failed to initialize HTTP client: {e}"))?;

        let releases: Vec<GitHubRelease> = client
            .get(GITHUB_RELEASES_API)
            .send()
            .await
            .map_err(|e| format!("Failed to query GitHub Releases: {e}"))?
            .error_for_status()
            .map_err(|e| format!("GitHub Releases API returned error: {e}"))?
            .json()
            .await
            .map_err(|e| format!("Failed to parse GitHub Releases response: {e}"))?;

        let (release_tag, asset_name, asset_url, asset_size) = releases
            .into_iter()
            .filter(|r| !r.draft)
            .find_map(|r| {
                r.assets
                    .into_iter()
                    .find(|a| asset_matches_host(&a.name))
                    .map(|a| (r.tag_name, a.name, a.browser_download_url, a.size))
            })
            .ok_or_else(|| {
                "No matching adryfish/fingerprint-chromium release asset found for this OS"
                    .to_string()
            })?;

        let download_url = apply_mirror_prefix(&asset_url, mirror.as_deref());
        let user_data_dir = self.user_data_dir.clone();
        let runtime_root = resolve_runtime_root(&user_data_dir);
        let staging_dir = runtime_root.join(format!(".staging-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&staging_dir).map_err(|e| e.to_string())?;
        let archive_path = staging_dir.join(&asset_name);

        let result: Result<KernelManifest, String> = async {
            emit_progress(
                events,
                FingerprintBrowserDownloadProgress {
                    phase: "downloading".to_string(),
                    version: Some(release_tag.clone()),
                    downloaded_bytes: 0,
                    total_bytes: (asset_size > 0).then_some(asset_size),
                    percent: Some(0.0),
                    message: Some(format!("正在下载 {asset_name} ({release_tag})")),
                },
            );

            let mut resp = client
                .get(&download_url)
                .send()
                .await
                .map_err(|e| format!("Failed to download kernel archive: {e}"))?
                .error_for_status()
                .map_err(|e| format!("Kernel download returned error: {e}"))?;

            let total_bytes = resp
                .content_length()
                .or_else(|| (asset_size > 0).then_some(asset_size));
            let mut out = std::fs::File::create(&archive_path).map_err(|e| e.to_string())?;
            let mut downloaded: u64 = 0;
            let mut last_emit = Instant::now();

            while let Some(chunk) = resp
                .chunk()
                .await
                .map_err(|e| format!("Download stream interrupted: {e}"))?
            {
                out.write_all(&chunk).map_err(|e| e.to_string())?;
                downloaded = downloaded.saturating_add(chunk.len() as u64);
                if last_emit.elapsed() >= Duration::from_millis(200) {
                    let percent = total_bytes
                        .filter(|t| *t > 0)
                        .map(|t| ((downloaded as f64 / t as f64) * 100.0).min(100.0));
                    emit_progress(
                        events,
                        FingerprintBrowserDownloadProgress {
                            phase: "downloading".to_string(),
                            version: Some(release_tag.clone()),
                            downloaded_bytes: downloaded,
                            total_bytes,
                            percent,
                            message: Some(format!("正在下载 {asset_name}")),
                        },
                    );
                    last_emit = Instant::now();
                }
            }
            out.flush().map_err(|e| e.to_string())?;
            drop(out);

            emit_progress(
                events,
                FingerprintBrowserDownloadProgress {
                    phase: "extracting".to_string(),
                    version: Some(release_tag.clone()),
                    downloaded_bytes: downloaded,
                    total_bytes,
                    percent: Some(100.0),
                    message: Some("下载完成，正在解压内核...".to_string()),
                },
            );

            let extract_dir = staging_dir.join("extracted");
            let archive_clone = archive_path.clone();
            let extract_clone = extract_dir.clone();
            tokio::task::spawn_blocking(move || extract_archive(&archive_clone, &extract_clone))
                .await
                .map_err(|e| e.to_string())??;

            let extracted_exe = find_chromium_executable(&extract_dir).ok_or_else(|| {
                "Extracted archive did not contain a recognizable Chromium executable".to_string()
            })?;
            let rel_exe = extracted_exe
                .strip_prefix(&extract_dir)
                .map_err(|e| e.to_string())?
                .to_path_buf();

            self.stop_all();

            let final_dir = runtime_root.join(&release_tag);
            if final_dir.exists() {
                std::fs::remove_dir_all(&final_dir).map_err(|e| e.to_string())?;
            }
            std::fs::rename(&extract_dir, &final_dir).map_err(|e| e.to_string())?;

            let final_exe = final_dir.join(&rel_exe);
            let manifest = KernelManifest {
                version: release_tag.clone(),
                tag: release_tag.clone(),
                executable_path: final_exe.to_string_lossy().to_string(),
                install_dir: final_dir.to_string_lossy().to_string(),
                source: KernelSource::ManagedRelease,
                source_url: Some(download_url),
                sha256: None,
                installed_at: chrono::Utc::now().to_rfc3339(),
            };
            save_active_manifest(&user_data_dir, &manifest)?;

            let mut next_cfg = self.load_config().await;
            next_cfg.enabled = true;
            next_cfg.auto_install_on_startup = true;
            self.save_config(&next_cfg, events).await?;

            emit_progress(
                events,
                FingerprintBrowserDownloadProgress {
                    phase: "completed".to_string(),
                    version: Some(release_tag.clone()),
                    downloaded_bytes: downloaded,
                    total_bytes,
                    percent: Some(100.0),
                    message: Some(format!("指纹浏览器内核 {release_tag} 安装完成")),
                },
            );

            info!(
                "Installed fingerprint-chromium {} at {}",
                manifest.version, manifest.executable_path
            );
            Ok(manifest)
        }
        .await;

        let _ = std::fs::remove_dir_all(&staging_dir);
        if let Err(err) = &result {
            emit_progress(
                events,
                FingerprintBrowserDownloadProgress {
                    phase: "error".to_string(),
                    version: Some(release_tag),
                    downloaded_bytes: 0,
                    total_bytes: None,
                    percent: None,
                    message: Some(err.clone()),
                },
            );
        }
        result
    }

    pub async fn launch_profile(
        &self,
        profile_id: Option<&str>,
        mode: LaunchMode,
        headed: bool,
        initial_url: Option<&str>,
    ) -> Result<RunningBrowserInstance, String> {
        let cfg = self.load_config().await;
        let (executable, _, _) = self
            .resolve_effective_kernel(cfg.custom_executable_path.as_deref())
            .ok_or_else(|| {
                "Fingerprint Chromium kernel is not installed. Please install or import it in Settings -> Browser & Desktop Control."
                    .to_string()
            })?;

        let store = self.profile_store();
        let target_id = profile_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&cfg.default_profile_id)
            .to_string();
        let profile = {
            let store_clone = store.clone();
            let id_clone = target_id.clone();
            tokio::task::spawn_blocking(move || store_clone.get_profile(&id_clone))
                .await
                .map_err(|e| format!("Failed to join profile lookup task: {e}"))??
                .ok_or_else(|| format!("Fingerprint profile not found: {target_id}"))?
        };

        let _ = self.prune_and_list_running();

        // Reuse an already-running compatible instance for the same profile.
        if let Ok(map) = self.instances.lock() {
            if let Some(existing) = map.get(&profile.id) {
                if existing.info.mode == mode
                    && (mode == LaunchMode::Cdp || existing.info.headed == headed)
                {
                    return Ok(existing.info.clone());
                }
            }
        }
        // Stop any previous instance for this profile so `--user-data-dir` lock is released.
        let _ = self.stop_profile(&profile.id);

        let profile_dir = store.user_data_dir_for(&profile.id);
        std::fs::create_dir_all(&profile_dir).map_err(|e| e.to_string())?;

        let effective_headed = match mode {
            LaunchMode::Login => true,
            LaunchMode::Cdp => headed,
        };
        let cdp_port = match mode {
            LaunchMode::Cdp => Some(allocate_loopback_port()?),
            LaunchMode::Login => None,
        };
        let args = build_chromium_launch_args(
            &profile,
            &profile_dir,
            cdp_port,
            !effective_headed,
            initial_url,
        );

        let mut cmd = process_manager::create_command(&executable);
        cmd.args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        let child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn fingerprint Chromium: {e}"))?;
        let pid = child.id();

        let (cdp_url, ws_endpoint) = if let Some(port) = cdp_port {
            let base_url = format!("http://127.0.0.1:{port}");
            let ws = probe_cdp_ws_endpoint(port, Duration::from_secs(15)).await;
            if ws.is_none() {
                warn!(
                    "Fingerprint Chromium profile '{}' started (pid {}) on port {}, but /json/version did not respond within 15s",
                    profile.id, pid, port
                );
            }
            (Some(base_url), ws)
        } else {
            (None, None)
        };

        let info = RunningBrowserInstance {
            profile_id: profile.id.clone(),
            profile_name: profile.name.clone(),
            pid,
            mode,
            headed: effective_headed,
            cdp_port,
            cdp_url,
            ws_endpoint,
            user_data_dir: profile_dir.to_string_lossy().to_string(),
            started_at: chrono::Utc::now().to_rfc3339(),
        };

        if let Ok(mut map) = self.instances.lock() {
            map.insert(
                profile.id.clone(),
                ManagedChild {
                    child,
                    info: info.clone(),
                },
            );
        }

        info!(
            "Launched fingerprint Chromium profile '{}' ({:?}, pid {}, cdp={:?})",
            info.profile_id, info.mode, info.pid, info.cdp_url
        );
        Ok(info)
    }

    pub async fn open_preview_target(
        &self,
        profile_id: Option<&str>,
        url: &str,
        existing_target_id: Option<&str>,
    ) -> Result<PreviewTargetInfo, String> {
        let instance = self
            .launch_profile(profile_id, LaunchMode::Cdp, false, None)
            .await?;
        let port = instance
            .cdp_port
            .ok_or_else(|| "Fingerprint browser CDP port unavailable".to_string())?;
        let cdp_url = instance
            .cdp_url
            .clone()
            .unwrap_or_else(|| format!("http://127.0.0.1:{port}"));

        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(6))
            .build()
            .map_err(|e| format!("Failed to create CDP HTTP client: {e}"))?;

        let list_url = format!("{cdp_url}/json/list");
        let targets: Vec<CdpTargetEntry> = client
            .get(&list_url)
            .send()
            .await
            .map_err(|e| format!("Failed to query CDP targets: {e}"))?
            .error_for_status()
            .map_err(|e| format!("CDP /json/list returned error: {e}"))?
            .json()
            .await
            .map_err(|e| format!("Failed to parse CDP /json/list: {e}"))?;

        let page_targets: Vec<CdpTargetEntry> = targets
            .into_iter()
            .filter(|t| t.target_type == "page" && t.web_socket_debugger_url.is_some())
            .collect();

        if let Some(wanted_id) = existing_target_id.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(found) = page_targets.iter().find(|t| t.id == wanted_id) {
                return Ok(PreviewTargetInfo {
                    profile_id: instance.profile_id,
                    cdp_port: port,
                    cdp_url,
                    target_id: found.id.clone(),
                    page_ws_url: found.web_socket_debugger_url.clone().unwrap_or_default(),
                    url: found.url.clone(),
                    title: found.title.clone(),
                });
            }
        }

        if let Some(blank) = page_targets.iter().find(|t| {
            t.url.is_empty()
                || t.url == "about:blank"
                || t.url.starts_with("chrome://newtab")
                || t.url == url
        }) {
            return Ok(PreviewTargetInfo {
                profile_id: instance.profile_id,
                cdp_port: port,
                cdp_url,
                target_id: blank.id.clone(),
                page_ws_url: blank.web_socket_debugger_url.clone().unwrap_or_default(),
                url: blank.url.clone(),
                title: blank.title.clone(),
            });
        }

        let encoded_url = urlencoding::encode(url);
        let new_url = format!("{cdp_url}/json/new?{encoded_url}");
        let created_resp = match client.put(&new_url).send().await {
            Ok(resp) if resp.status().is_success() => resp,
            _ => client
                .get(&new_url)
                .send()
                .await
                .map_err(|e| format!("Failed to open new CDP tab: {e}"))?
                .error_for_status()
                .map_err(|e| format!("CDP /json/new returned error: {e}"))?,
        };
        let created: CdpTargetEntry = created_resp
            .json()
            .await
            .map_err(|e| format!("Failed to parse CDP /json/new response: {e}"))?;
        let page_ws_url = created
            .web_socket_debugger_url
            .ok_or_else(|| "CDP target missing webSocketDebuggerUrl".to_string())?;

        Ok(PreviewTargetInfo {
            profile_id: instance.profile_id,
            cdp_port: port,
            cdp_url,
            target_id: created.id,
            page_ws_url,
            url: created.url,
            title: created.title,
        })
    }

    pub async fn close_preview_target(
        &self,
        profile_id: &str,
        target_id: &str,
    ) -> Result<bool, String> {
        let port = {
            let map = self
                .instances
                .lock()
                .map_err(|_| "Fingerprint browser runtime lock poisoned".to_string())?;
            map.get(profile_id).and_then(|m| m.info.cdp_port)
        };
        let Some(port) = port else {
            return Ok(false);
        };
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(3))
            .build()
            .map_err(|e| e.to_string())?;
        let close_url = format!("http://127.0.0.1:{port}/json/close/{target_id}");
        let ok = client
            .get(&close_url)
            .send()
            .await
            .map(|r| r.status().is_success())
            .unwrap_or(false);
        Ok(ok)
    }

    pub fn open_runtime_dir(&self) -> Result<String, String> {
        let dir = self.runtime_dir();
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path_str = dir.to_string_lossy().to_string();

        #[cfg(not(test))]
        {
            #[cfg(target_os = "windows")]
            {
                process_manager::create_command("explorer")
                    .arg(&dir)
                    .spawn()
                    .map_err(|e| e.to_string())?;
            }
            #[cfg(target_os = "macos")]
            {
                process_manager::create_command("open")
                    .arg(&dir)
                    .spawn()
                    .map_err(|e| e.to_string())?;
            }
            #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
            {
                process_manager::create_command("xdg-open")
                    .arg(&dir)
                    .spawn()
                    .map_err(|e| e.to_string())?;
            }
        }

        Ok(path_str)
    }
}

/// Parses `ai.fingerprint_browser` JSON accepting both canonical `camelCase`
/// (Tauri `FingerprintBrowserConfig`) and `snake_case` keys.
pub fn parse_fingerprint_browser_config(val: &Value) -> FingerprintBrowserConfig {
    let mut cfg = FingerprintBrowserConfig::default();
    let Some(obj) = val.as_object() else {
        return cfg;
    };
    if let Some(v) = obj.get("enabled").and_then(Value::as_bool) {
        cfg.enabled = v;
    }
    if let Some(v) = obj
        .get("autoInstallOnStartup")
        .or_else(|| obj.get("auto_install_on_startup"))
        .and_then(Value::as_bool)
    {
        cfg.auto_install_on_startup = v;
    }
    if let Some(v) = obj
        .get("useWithSlipwing")
        .or_else(|| obj.get("use_with_slipwing"))
        .and_then(Value::as_bool)
    {
        cfg.use_with_slipwing = v;
    }
    if let Some(v) = obj
        .get("defaultProfileId")
        .or_else(|| obj.get("default_profile_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        cfg.default_profile_id = v.to_string();
    }
    if let Some(v) = obj
        .get("customExecutablePath")
        .or_else(|| obj.get("custom_executable_path"))
    {
        cfg.custom_executable_path = v
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
    }
    if let Some(v) = obj
        .get("downloadMirrorPrefix")
        .or_else(|| obj.get("download_mirror_prefix"))
    {
        cfg.download_mirror_prefix = v
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
    }
    cfg
}

fn load_legacy_state_executable(
    user_data_dir: &Path,
) -> Option<(PathBuf, KernelSource, Option<String>)> {
    let legacy_path = resolve_profiles_root(user_data_dir).join("state.json");
    let raw = std::fs::read_to_string(legacy_path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let exe_str = val
        .get("customExecutablePath")
        .or_else(|| val.get("executablePath"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let exe_path = PathBuf::from(exe_str);
    if !exe_path.is_file() {
        return None;
    }
    let version = val
        .get("kernelVersion")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| Some("local".to_string()));
    Some((exe_path, KernelSource::LocalImport, version))
}

/// Resolves a pre-bundled `fingerprint-chromium` kernel shipped alongside the
/// Electron or Tauri executable.
pub fn resolve_bundled_executable() -> Option<(PathBuf, Option<String>)> {
    let exe = std::env::current_exe().ok();
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    resolve_bundled_executable_from(exe.as_deref(), Some(manifest_dir))
}

pub fn resolve_bundled_executable_from(
    current_exe: Option<&Path>,
    manifest_dir: Option<&Path>,
) -> Option<(PathBuf, Option<String>)> {
    let mut candidates = Vec::new();
    if let Some(exe_dir) = current_exe.and_then(Path::parent) {
        if let Some(parent) = exe_dir.parent() {
            // Electron packaged layout: <AppRoot>/resources/bin/flint-daemon.exe -> <AppRoot>/resources/resources/fingerprint-chromium
            candidates.push(parent.join("resources").join("fingerprint-chromium"));
            candidates.push(parent.join("fingerprint-chromium"));
        }
        // Tauri / sibling layout
        candidates.push(exe_dir.join("resources").join("fingerprint-chromium"));
        candidates.push(exe_dir.join("fingerprint-chromium"));
    }
    if let Some(dir) = manifest_dir {
        candidates.push(
            dir.join("..")
                .join("..")
                .join("..")
                .join("apps")
                .join("desktop")
                .join("resources")
                .join("fingerprint-chromium"),
        );
        candidates.push(dir.join("resources").join("fingerprint-chromium"));
    }

    for root in candidates {
        if let Some(exe) = find_chromium_executable(&root) {
            let version = std::fs::read_to_string(root.join("version.txt"))
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            return Some((exe, version));
        }
    }
    None
}

/// Locates a Chromium executable inside a file or extracted directory.
pub fn find_chromium_executable(path: &Path) -> Option<PathBuf> {
    if path.is_file() {
        return Some(path.to_path_buf());
    }
    if !path.is_dir() {
        return None;
    }

    #[cfg(target_os = "windows")]
    let target_names: &[&str] = &["chrome.exe", "chromium.exe"];
    #[cfg(target_os = "macos")]
    let target_names: &[&str] = &["Chromium", "Google Chrome"];
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let target_names: &[&str] = &["chrome", "chromium"];

    let mut queue = VecDeque::new();
    queue.push_back((path.to_path_buf(), 0usize));
    while let Some((dir, depth)) = queue.pop_front() {
        if depth > 4 {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let entry_path = entry.path();
            if entry_path.is_file() {
                if let Some(name) = entry_path.file_name().and_then(|n| n.to_str()) {
                    if target_names
                        .iter()
                        .any(|target| name.eq_ignore_ascii_case(target))
                    {
                        return Some(entry_path);
                    }
                }
            } else if entry_path.is_dir() {
                queue.push_back((entry_path, depth + 1));
            }
        }
    }
    None
}

#[derive(Debug, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    assets: Vec<GitHubAsset>,
}

#[derive(Debug, Deserialize)]
struct GitHubAsset {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    size: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CdpTargetEntry {
    id: String,
    #[serde(rename = "type")]
    target_type: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    web_socket_debugger_url: Option<String>,
}

fn asset_matches_host(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    #[cfg(target_os = "windows")]
    {
        lower.ends_with("_windows_x64.zip")
    }
    #[cfg(target_os = "linux")]
    {
        lower.ends_with("_linux.tar.xz")
    }
    #[cfg(target_os = "macos")]
    {
        lower.ends_with("_macos.dmg")
    }
}

fn apply_mirror_prefix(url: &str, mirror_prefix: Option<&str>) -> String {
    let Some(prefix) = mirror_prefix.map(str::trim).filter(|s| !s.is_empty()) else {
        return url.to_string();
    };
    if prefix.ends_with('/') {
        format!("{prefix}{url}")
    } else {
        format!("{prefix}/{url}")
    }
}

fn emit_progress(events: &DaemonEventBus, progress: FingerprintBrowserDownloadProgress) {
    if let Ok(payload) = serde_json::to_value(progress) {
        events.emit(FINGERPRINT_BROWSER_PROGRESS_EVENT, payload);
    }
}

fn safe_join_extract(root: &Path, entry_path: &Path) -> Option<PathBuf> {
    let mut cleaned = PathBuf::new();
    for component in entry_path.components() {
        match component {
            Component::Normal(part) => cleaned.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    if cleaned.as_os_str().is_empty() {
        None
    } else {
        Some(root.join(cleaned))
    }
}

fn extract_archive(archive_path: &Path, dest_dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dest_dir).map_err(|e| e.to_string())?;
    let name_lower = archive_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();

    if name_lower.ends_with(".zip") {
        let file = std::fs::File::open(archive_path).map_err(|e| e.to_string())?;
        let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
        for idx in 0..archive.len() {
            let mut entry = archive.by_index(idx).map_err(|e| e.to_string())?;
            let Some(enclosed) = entry.enclosed_name() else {
                continue;
            };
            let Some(out_path) = safe_join_extract(dest_dir, &enclosed) else {
                continue;
            };
            if entry.is_dir() {
                std::fs::create_dir_all(&out_path).map_err(|e| e.to_string())?;
            } else {
                if let Some(parent) = out_path.parent() {
                    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                let mut out_file = std::fs::File::create(&out_path).map_err(|e| e.to_string())?;
                std::io::copy(&mut entry, &mut out_file).map_err(|e| e.to_string())?;
            }
        }
        return Ok(());
    }

    if name_lower.ends_with(".tar.xz") {
        let file = std::fs::File::open(archive_path).map_err(|e| e.to_string())?;
        let decoder = xz2::read::XzDecoder::new(file);
        let mut archive = tar::Archive::new(decoder);
        for item in archive.entries().map_err(|e| e.to_string())? {
            let mut entry = item.map_err(|e| e.to_string())?;
            let rel_path = entry.path().map_err(|e| e.to_string())?.into_owned();
            let Some(out_path) = safe_join_extract(dest_dir, &rel_path) else {
                continue;
            };
            if let Some(parent) = out_path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            entry.unpack(&out_path).map_err(|e| e.to_string())?;
        }
        return Ok(());
    }

    Err(format!(
        "Unsupported archive format for automated extraction: {}. Please extract manually and use local import.",
        archive_path.display()
    ))
}

fn allocate_loopback_port() -> Result<u16, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("Failed to reserve loopback CDP port: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read reserved port: {e}"))?
        .port();
    drop(listener);
    Ok(port)
}

async fn probe_cdp_ws_endpoint(port: u16, timeout: Duration) -> Option<String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(800))
        .build()
        .ok()?;
    let url = format!("http://127.0.0.1:{port}/json/version");
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Ok(resp) = client.get(&url).send().await {
            if resp.status().is_success() {
                if let Ok(json) = resp.json::<Value>().await {
                    if let Some(ws) = json
                        .get("webSocketDebuggerUrl")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                    {
                        return Some(ws);
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::FlintStorageRoots;
    use crate::remote_spark_voice::{register_remote_spark_voice_commands, RemoteSparkVoiceStore};
    use crate::DaemonRouter;
    use serde_json::json;
    use std::fs;
    use uuid::Uuid;

    fn fresh_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "flint-fp-browser-test-{label}-{}",
            Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[tokio::test]
    async fn reads_existing_tauri_active_manifest_profiles_and_app_config() {
        let root = fresh_temp_dir("tauri-compat");
        let roots = FlintStorageRoots::from_test_root(root.clone());

        // 1. Seed a fake installed fingerprint-chromium binary + Tauri `active.json`
        let install_dir = roots
            .user_data_dir
            .join("runtimes")
            .join("fingerprint-chromium")
            .join("150.0.7871.186");
        fs::create_dir_all(&install_dir).unwrap();
        let fake_chrome = install_dir.join(if cfg!(windows) { "chrome.exe" } else { "chrome" });
        fs::write(&fake_chrome, b"fake-chromium-binary").unwrap();

        let active_manifest_path = roots
            .user_data_dir
            .join("runtimes")
            .join("fingerprint-chromium")
            .join("active.json");
        fs::write(
            &active_manifest_path,
            serde_json::to_string_pretty(&json!({
                "version": "150.0.7871.186",
                "tag": "150.0.7871.186",
                "executablePath": fake_chrome.to_string_lossy(),
                "installDir": install_dir.to_string_lossy(),
                "source": "managedRelease",
                "sourceUrl": "https://github.com/adryfish/fingerprint-chromium/releases/download/150.0.7871.186/test.zip",
                "installedAt": "2026-12-07T08:00:00Z"
            }))
            .unwrap(),
        )
        .unwrap();

        // 2. Seed Tauri `data/fingerprint-browser/profiles.json` with `agent-default` + a user profile
        let profiles_dir = roots.user_data_dir.join("fingerprint-browser");
        fs::create_dir_all(&profiles_dir).unwrap();
        fs::write(
            profiles_dir.join("profiles.json"),
            serde_json::to_string_pretty(&json!({
                "version": 1,
                "profiles": [
                    {
                        "id": "agent-default",
                        "name": "Agent 默认环境",
                        "description": "Existing Tauri default profile",
                        "seed": 778899,
                        "platform": "windows",
                        "brand": "Chrome",
                        "timezone": "Asia/Shanghai",
                        "lang": "zh-CN",
                        "acceptLang": "zh-CN,zh,en-US,en",
                        "disableSpoofing": [],
                        "createdAt": "2026-12-07T08:00:00Z",
                        "updatedAt": "2026-12-07T08:00:00Z"
                    },
                    {
                        "id": "work-account",
                        "name": "Work Account",
                        "description": "Isolated account",
                        "seed": 112233,
                        "platform": "windows",
                        "brand": "Edge",
                        "disableSpoofing": ["gpu"],
                        "createdAt": "2026-12-07T08:05:00Z",
                        "updatedAt": "2026-12-07T08:05:00Z"
                    }
                ]
            }))
            .unwrap(),
        )
        .unwrap();

        // 3. Seed Tauri `config/app.json` with `ai.fingerprint_browser`
        let config_path = root.join("config").join("app.json");
        fs::create_dir_all(config_path.parent().unwrap()).unwrap();
        fs::write(
            &config_path,
            serde_json::to_string_pretty(&json!({
                "ai": {
                    "computer_use_enabled": true,
                    "computer_use_engine": "slipwing",
                    "fingerprint_browser": {
                        "enabled": true,
                        "autoInstallOnStartup": true,
                        "useWithSlipwing": true,
                        "defaultProfileId": "agent-default",
                        "downloadMirrorPrefix": "https://mirror.example/"
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        // 4. Query through full DaemonRouter RPC (`fingerprint_browser_get_status`)
        let config_store = Arc::new(ConfigStore::new(config_path.clone()));
        let store = Arc::new(RemoteSparkVoiceStore::with_roots(
            roots.clone(),
            Arc::clone(&config_store),
        ));
        let mut router = DaemonRouter::new();
        register_remote_spark_voice_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(32);

        let resp = router
            .dispatch("fingerprint_browser_get_status", json!({}), events.clone())
            .await;
        assert!(resp.error.is_none(), "unexpected RPC error: {:?}", resp.error);
        let status = resp.result.unwrap();

        assert_eq!(status["installed"], true);
        assert_eq!(status["enabled"], true);
        assert_eq!(status["useWithSlipwing"], true);
        assert_eq!(status["slipwingInjected"], true);
        assert_eq!(status["kernelSource"], "managedRelease");
        assert_eq!(status["kernelVersion"], "150.0.7871.186");
        assert_eq!(
            status["executablePath"].as_str(),
            Some(fake_chrome.to_string_lossy().as_ref())
        );
        assert_eq!(status["defaultProfileId"], "agent-default");
        assert_eq!(status["downloadMirrorPrefix"], "https://mirror.example/");

        let profiles = status["profiles"].as_array().unwrap();
        assert_eq!(profiles.len(), 2);
        assert_eq!(profiles[0]["id"], "agent-default");
        assert_eq!(profiles[0]["seed"], 778899);
        assert_eq!(profiles[1]["id"], "work-account");

        // 5. Verify Slipwing env injection picks up the installed kernel & agent-default seed
        let env_pairs = store.fingerprint_browser_runtime().resolve_slipwing_env().await;
        let env_map: HashMap<String, String> = env_pairs.into_iter().collect();
        assert_eq!(
            env_map.get("AGENT_BROWSER_EXECUTABLE_PATH").map(String::as_str),
            Some(fake_chrome.to_string_lossy().as_ref())
        );
        assert_eq!(
            env_map.get("AGENT_DESKTOP_SPACE_CHROME").map(String::as_str),
            Some(fake_chrome.to_string_lossy().as_ref())
        );
        assert!(env_map
            .get("AGENT_BROWSER_ARGS")
            .unwrap()
            .lines()
            .any(|line| line == "--fingerprint=778899"));

        // 6. Verify settings updates persist to `config/app.json` under `ai.fingerprint_browser`
        let updated = router
            .dispatch(
                "fingerprint_browser_update_settings",
                json!({
                    "request": {
                        "useWithSlipwing": false,
                        "downloadMirrorPrefix": null
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(updated["useWithSlipwing"], false);
        assert_eq!(updated["slipwingInjected"], false);
        assert!(updated["downloadMirrorPrefix"].is_null());

        let persisted_app: Value =
            serde_json::from_str(&fs::read_to_string(&config_path).unwrap()).unwrap();
        assert_eq!(
            persisted_app["ai"]["fingerprint_browser"]["useWithSlipwing"],
            false
        );

        // 7. Verify `fingerprint_browser_set_default_profile` persists to `ai.fingerprint_browser`
        let switched = router
            .dispatch(
                "fingerprint_browser_set_default_profile",
                json!({ "request": { "profileId": "work-account" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(switched["defaultProfileId"], "work-account");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolves_electron_bundled_fingerprint_chromium_path() {
        let app_root = fresh_temp_dir("electron-fp-bundled");
        let fake_exe = app_root
            .join("resources")
            .join("bin")
            .join("flint-daemon.exe");
        fs::create_dir_all(fake_exe.parent().unwrap()).unwrap();
        fs::write(&fake_exe, b"stub").unwrap();

        let fp_root = app_root
            .join("resources")
            .join("resources")
            .join("fingerprint-chromium");
        fs::create_dir_all(&fp_root).unwrap();
        let chrome_name = if cfg!(target_os = "windows") {
            "chrome.exe"
        } else if cfg!(target_os = "macos") {
            "Chromium"
        } else {
            "chrome"
        };
        let chrome_bin = fp_root.join(chrome_name);
        fs::write(&chrome_bin, b"fake-chrome").unwrap();
        fs::write(fp_root.join("version.txt"), "150.0.7871.186\n").unwrap();

        let (resolved_exe, version) =
            resolve_bundled_executable_from(Some(&fake_exe), None)
                .expect("should resolve bundled fingerprint-chromium from Electron layout");
        assert_eq!(resolved_exe, chrome_bin);
        assert_eq!(version.as_deref(), Some("150.0.7871.186"));

        let _ = fs::remove_dir_all(&app_root);
    }
}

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
use std::io::{self, Read, Write};
use std::net::TcpListener;
use std::path::{Component, Path, PathBuf};
use std::process::{Child, ExitStatus, Stdio};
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
use crate::extensions::owned_process::{spawn_std, TreeGuard};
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

// Only a tree handle returned by a local spawn confers process ownership.
// A profile id, executable, reported PID or attached Slipwing route does not.
enum BrowserProcess {
    Owned {
        root: Child,
        tree: TreeGuard,
    },
    // The older status RPC fixture supplies an already-waited std Child.
    // Never adopt a live child that was not born in one of our trees.
    #[cfg(test)]
    ExitedFixture(ExitStatus),
}

impl BrowserProcess {
    fn try_wait(&mut self, cdp_port: Option<u16>) -> io::Result<Option<ExitStatus>> {
        match self {
            #[cfg(unix)]
            Self::Owned { root, tree } => {
                let _ = cdp_port;
                // Reaping the last group member frees its PGID for reuse. Disarm
                // the guard while the unreaped root still reserves that number.
                if !root_exited_without_reaping(root)? {
                    return Ok(None);
                }
                tree.terminate()?;
                root.wait().map(Some)
            }
            #[cfg(windows)]
            Self::Owned { root, tree } => {
                let Some(status) = root.try_wait()? else {
                    return Ok(None);
                };
                // On Windows, Chromium's outer launcher process may relaunch the real
                // browser process inside our inherited JobObject and exit cleanly (code 0).
                // For CDP launches, treat that clean handoff as still running while the
                // JobObject holds live processes and the assigned CDP port stays reachable.
                if status.success() {
                    if let Some(port) = cdp_port {
                        if tree.has_live_processes().unwrap_or(false) && cdp_port_accepting(port) {
                            return Ok(None);
                        }
                    }
                }
                Ok(Some(status))
            }
            #[cfg(all(not(unix), not(windows)))]
            Self::Owned { root, .. } => {
                let _ = cdp_port;
                root.try_wait()
            }
            #[cfg(test)]
            Self::ExitedFixture(status) => {
                let _ = cdp_port;
                Ok(Some(*status))
            }
        }
    }

    fn terminate(&mut self) -> io::Result<()> {
        match self {
            Self::Owned { root, tree } => {
                tree.terminate()?;
                root.wait().map(|_| ())
            }
            #[cfg(test)]
            Self::ExitedFixture(_) => Ok(()),
        }
    }
}

// Child::try_wait reaps on Unix. Observe only the still-owned child's state;
// never reconstruct a process handle or a signal target from a numeric PID.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn root_exited_without_reaping(root: &Child) -> io::Result<bool> {
    let stat = std::fs::read(format!("/proc/{}/stat", root.id()))?;
    // The parenthesized command may contain spaces, ')' and non-UTF-8 bytes.
    let state = stat
        .rsplit(|b| *b == b')')
        .next()
        .and_then(|fields| fields.strip_prefix(b" "))
        .and_then(|fields| fields.first())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing child process state"))?;
    Ok(matches!(state, b'Z' | b'X'))
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "android"))))]
fn root_exited_without_reaping(root: &Child) -> io::Result<bool> {
    let output = process_manager::create_command("/bin/ps")
        .args(["-o", "stat=", "-p", &root.id().to_string()])
        .output()?;
    if output.status.success() {
        if let Some(state) = output.stdout.iter().find(|b| !b.is_ascii_whitespace()) {
            return Ok(*state == b'Z');
        }
    }
    Err(io::Error::other("cannot query owned browser process state"))
}

struct ManagedChild {
    child: BrowserProcess,
    info: RunningBrowserInstance,
}

type LaunchResult = Result<RunningBrowserInstance, String>;
type LaunchWait = tokio::sync::watch::Receiver<Option<LaunchResult>>;

struct LaunchAttempt {
    mode: LaunchMode,
    headed: bool,
    result: tokio::sync::watch::Sender<Option<LaunchResult>>,
}

enum BrowserSlot {
    Starting {
        attempt: Arc<LaunchAttempt>,
        process: Option<ManagedChild>,
    },
    Ready(ManagedChild),
}

impl BrowserSlot {
    fn stop(&mut self) -> Result<(), String> {
        let process = match self {
            Self::Starting { attempt, process } => {
                // Cancel publication even if reaping fails and the slot has to
                // remain owned for a subsequent stop. Waiters must not hang
                // after the launching RPC future is dropped.
                if attempt.result.borrow().is_none() {
                    attempt
                        .result
                        .send_replace(Some(Err("Fingerprint browser startup was stopped".into())));
                }
                process.as_mut()
            }
            Self::Ready(p) => Some(p),
        };
        if let Some(p) = process {
            // The browser root may have exited while its renderers are still
            // running. Terminate the owned tree even when try_wait saw an exit.
            p.child.terminate().map_err(|e| {
                format!(
                    "Failed to stop fingerprint Chromium profile '{}': {e}",
                    p.info.profile_id
                )
            })?;
        }
        Ok(())
    }
}

enum LaunchReservation<'a> {
    Ready(RunningBrowserInstance),
    Wait(LaunchWait),
    Owner(LaunchGuard<'a>),
}

// The reservation owns cleanup even when the launching RPC future is dropped.
struct LaunchGuard<'a> {
    runtime: &'a DaemonFingerprintBrowserRuntime,
    profile: String,
    attempt: Arc<LaunchAttempt>,
}

impl LaunchGuard<'_> {
    fn with_slot<T>(
        &self,
        f: impl FnOnce(&mut Option<ManagedChild>) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut slots = self
            .runtime
            .instances
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        match slots.get_mut(&self.profile) {
            Some(BrowserSlot::Starting { attempt, process })
                if Arc::ptr_eq(attempt, &self.attempt) =>
            {
                f(process)
            }
            _ => Err("Fingerprint browser startup was stopped".into()),
        }
    }

    fn finish(&self, result: Result<Option<String>, String>) -> LaunchResult {
        let mut slots = self
            .runtime
            .instances
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let Some(slot @ BrowserSlot::Starting { .. }) = slots.get_mut(&self.profile) else {
            return Err("Fingerprint browser startup was stopped".into());
        };
        let BrowserSlot::Starting { attempt, process } = slot else {
            unreachable!()
        };
        if !Arc::ptr_eq(attempt, &self.attempt) {
            return Err("Fingerprint browser startup was superseded".into());
        }
        if let Some(Err(cancelled)) = attempt.result.borrow().as_ref() {
            return Err(cancelled.clone());
        }
        let result = result.and_then(|ws| {
            let managed = process
                .as_mut()
                .ok_or("Fingerprint Chromium was not spawned")?;
            if let Some(status) = managed
                .child
                .try_wait(managed.info.cdp_port)
                .map_err(|e| e.to_string())?
            {
                return Err(format!(
                    "Fingerprint Chromium exited during startup: {status}"
                ));
            }
            managed.info.ws_endpoint = ws;
            Ok(managed.info.clone())
        });
        self.attempt.result.send_replace(Some(result.clone()));
        if result.is_ok() {
            *slot = BrowserSlot::Ready(process.take().expect("validated spawned process"));
        } else {
            slot.stop()?;
            slots.remove(&self.profile);
        }
        result
    }
}

impl Drop for LaunchGuard<'_> {
    fn drop(&mut self) {
        let mut slots = self
            .runtime
            .instances
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some(slot) = slots.get_mut(&self.profile) {
            if matches!(slot, BrowserSlot::Starting { attempt, .. } if Arc::ptr_eq(attempt, &self.attempt))
            {
                match slot.stop() {
                    Ok(()) => {
                        slots.remove(&self.profile);
                    }
                    Err(e) => warn!("Failed to clean up fingerprint browser startup: {e}"),
                }
            }
        }
    }
}

async fn launch_outcome(mut wait: LaunchWait) -> LaunchResult {
    let ready = wait
        .wait_for(Option::is_some)
        .await
        .map_err(|_| "Fingerprint browser launch owner exited")?;
    ready.as_ref().expect("waited for result").clone()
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
    instances: StdMutex<HashMap<String, BrowserSlot>>,
    installing: Arc<AtomicBool>,
    browser_command: fn(&Path, &[String]) -> std::process::Command,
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
            browser_command: |exe, args| {
                let mut cmd = process_manager::create_command(exe);
                cmd.args(args);
                cmd
            },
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
        let mut map = self.instances.lock().unwrap_or_else(|p| p.into_inner());
        let mut list = Vec::new();
        map.retain(|profile, slot| {
            let BrowserSlot::Ready(p) = slot else {
                return true;
            };
            match p.child.try_wait(p.info.cdp_port) {
                Ok(None) => list.push(p.info.clone()),
                Ok(Some(_)) => match slot.stop() {
                    Ok(()) => return false,
                    Err(e) => warn!("Failed to clean up exited fingerprint browser: {e}"),
                },
                Err(e) => warn!("Failed to query fingerprint browser profile '{profile}': {e}"),
            }
            // On cleanup/query failure keep ownership for retry, but don't
            // advertise a browser whose root is not known to be running.
            true
        });
        list.sort_by(|a, b| a.profile_id.cmp(&b.profile_id));
        list
    }

    pub fn stop_profile(&self, profile_id: &str) -> Result<bool, String> {
        let mut map = self.instances.lock().unwrap_or_else(|p| p.into_inner());
        let Some(slot) = map.get_mut(profile_id) else {
            return Ok(false);
        };
        slot.stop()?;
        map.remove(profile_id);
        Ok(true)
    }

    pub fn stop_all(&self) {
        self.instances
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|_, slot| {
                if let Err(e) = slot.stop() {
                    warn!("Failed to stop fingerprint browser: {e}");
                    return true;
                }
                false
            });
    }

    fn reserve(
        &self,
        id: &str,
        mode: LaunchMode,
        headed: bool,
    ) -> Result<LaunchReservation<'_>, String> {
        let mut map = self.instances.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(slot) = map.get_mut(id) {
            match slot {
                BrowserSlot::Starting { attempt, .. } => {
                    return if attempt.mode == mode
                        && (mode == LaunchMode::Cdp || attempt.headed == headed)
                    {
                        Ok(LaunchReservation::Wait(attempt.result.subscribe()))
                    } else {
                        Err(format!(
                            "Fingerprint browser profile '{id}' is starting in another mode"
                        ))
                    };
                }
                BrowserSlot::Ready(p) => {
                    if p.child
                        .try_wait(p.info.cdp_port)
                        .map_err(|e| e.to_string())?
                        .is_none()
                        && p.info.mode == mode
                        && (mode == LaunchMode::Cdp || p.info.headed == headed)
                    {
                        return Ok(LaunchReservation::Ready(p.info.clone()));
                    }
                    slot.stop()?;
                }
            }
        }
        let attempt = Arc::new(LaunchAttempt {
            mode,
            headed,
            result: tokio::sync::watch::channel(None).0,
        });
        map.insert(
            id.to_owned(),
            BrowserSlot::Starting {
                attempt: attempt.clone(),
                process: None,
            },
        );
        Ok(LaunchReservation::Owner(LaunchGuard {
            runtime: self,
            profile: id.to_owned(),
            attempt,
        }))
    }

    #[cfg(test)]
    pub(crate) fn insert_running_child_for_test(
        &self,
        profile_id: String,
        info: RunningBrowserInstance,
        mut child: Child,
    ) {
        let status = child
            .try_wait()
            .unwrap()
            .expect("expected an exited test fixture");
        self.instances.lock().unwrap().insert(
            profile_id,
            BrowserSlot::Ready(ManagedChild {
                child: BrowserProcess::ExitedFixture(status),
                info,
            }),
        );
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
        self.stop_profile(profile_id)?;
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
            format!("Could not find Chromium executable (`chrome.exe` / `chrome`) at: {trimmed}")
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
                if let Some(safe_install_dir) =
                    resolve_confined_uninstall_dir(&runtime_root, &install_dir)
                {
                    let _ = std::fs::remove_dir_all(&safe_install_dir);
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

        let safe_release_tag = validate_release_path_segment(&release_tag, "release tag")?;
        let safe_asset_name = validate_release_path_segment(&asset_name, "release asset name")?;
        let download_url = apply_mirror_prefix(&asset_url, mirror.as_deref())?;
        let user_data_dir = self.user_data_dir.clone();
        let runtime_root = resolve_runtime_root(&user_data_dir);
        let staging_dir = runtime_root.join(format!(".staging-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&staging_dir).map_err(|e| e.to_string())?;
        let archive_path = staging_dir.join(&safe_asset_name);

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

            let final_dir = runtime_root.join(&safe_release_tag);
            match std::fs::symlink_metadata(&final_dir) {
                Ok(meta) => {
                    if is_reparse_or_symlink(&meta) {
                        return Err(format!(
                            "Refusing to overwrite symlink/reparse point at {}",
                            final_dir.display()
                        ));
                    }
                    let safe_existing =
                        resolve_confined_uninstall_dir(&runtime_root, &final_dir).ok_or_else(
                            || {
                                format!(
                                    "Refusing to overwrite unconfined target directory: {}",
                                    final_dir.display()
                                )
                            },
                        )?;
                    std::fs::remove_dir_all(&safe_existing).map_err(|e| e.to_string())?;
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.to_string()),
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
        // An explicit profile is reservable before the first await. In particular,
        // stop cannot race an asynchronous settings/profile lookup and miss it.
        let (target_id, config) = match profile_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => (id.to_owned(), None),
            None => {
                let cfg = self.load_config().await;
                (cfg.default_profile_id.clone(), Some(cfg))
            }
        };
        let effective_headed = mode == LaunchMode::Login || headed;
        let guard = match self.reserve(&target_id, mode, effective_headed)? {
            LaunchReservation::Ready(info) => return Ok(info),
            LaunchReservation::Wait(wait) => return launch_outcome(wait).await,
            LaunchReservation::Owner(guard) => guard,
        };
        let cfg = match config {
            Some(cfg) => cfg,
            None => self.load_config().await,
        };
        let result = self
            .spawn_reserved(
                &guard,
                &cfg,
                &self.profile_store(),
                mode,
                effective_headed,
                initial_url,
            )
            .await;
        guard.finish(result)
    }

    async fn spawn_reserved(
        &self,
        guard: &LaunchGuard<'_>,
        cfg: &FingerprintBrowserConfig,
        store: &FingerprintProfileStore,
        mode: LaunchMode,
        effective_headed: bool,
        initial_url: Option<&str>,
    ) -> Result<Option<String>, String> {
        let target_id = &guard.profile;
        let (executable, _, _) = self
            .resolve_effective_kernel(cfg.custom_executable_path.as_deref())
            .ok_or_else(|| {
                "Fingerprint Chromium kernel is not installed. Please install or import it in Settings -> Browser & Desktop Control."
                    .to_string()
            })?;

        let profile = {
            let store_clone = store.clone();
            let id_clone = target_id.clone();
            tokio::task::spawn_blocking(move || store_clone.get_profile(&id_clone))
                .await
                .map_err(|e| format!("Failed to join profile lookup task: {e}"))??
                .ok_or_else(|| format!("Fingerprint profile not found: {target_id}"))?
        };

        if &profile.id != target_id {
            return Err("Fingerprint profile identity changed during startup".into());
        }
        let profile_dir = store.user_data_dir_for(&profile.id);
        std::fs::create_dir_all(&profile_dir).map_err(|e| e.to_string())?;

        let validated_initial_url = validate_optional_browser_url(initial_url)?;
        let cdp_port = match mode {
            LaunchMode::Cdp => Some(allocate_loopback_port()?),
            LaunchMode::Login => None,
        };
        let args = build_chromium_launch_args(
            &profile,
            &profile_dir,
            cdp_port,
            !effective_headed,
            validated_initial_url.as_deref(),
        );

        let mut cmd = (self.browser_command)(&executable, &args);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        // Commit the child to the reserved slot in the same critical section as
        // spawn: stop can neither miss the process nor reap a later generation.
        guard.with_slot(|process| {
            let (root, tree) = spawn_std(&mut cmd)
                .map_err(|e| format!("Failed to spawn managed fingerprint Chromium: {e}"))?;
            let info = RunningBrowserInstance {
                profile_id: profile.id,
                profile_name: profile.name,
                pid: root.id(),
                mode,
                headed: effective_headed,
                cdp_port,
                cdp_url: cdp_port.map(|p| format!("http://127.0.0.1:{p}")),
                ws_endpoint: None,
                user_data_dir: profile_dir.to_string_lossy().into_owned(),
                started_at: chrono::Utc::now().to_rfc3339(),
            };
            *process = Some(ManagedChild {
                child: BrowserProcess::Owned { root, tree },
                info,
            });
            Ok(())
        })?;
        let Some(port) = cdp_port else {
            return Ok(None);
        };
        tokio::select! {
            _ = launch_outcome(guard.attempt.result.subscribe()) => Err("Fingerprint browser startup was stopped".into()),
            ws = probe_cdp_ws_endpoint(port, Duration::from_secs(15)) => ws.map(Some)
                .ok_or_else(|| format!("Fingerprint Chromium CDP endpoint on port {port} was not ready within 15s")),
        }
    }

    pub async fn open_preview_target(
        &self,
        profile_id: Option<&str>,
        url: &str,
        existing_target_id: Option<&str>,
    ) -> Result<PreviewTargetInfo, String> {
        let safe_url = validate_preview_navigation_url(url)?;
        let validated_existing_target_id = existing_target_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(validate_cdp_target_id)
            .transpose()?;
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
            .no_proxy()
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

        if let Some(wanted_id) = validated_existing_target_id.as_deref() {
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
                || t.url == safe_url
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

        let encoded_url = urlencoding::encode(&safe_url);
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
            match map.get(profile_id) {
                Some(BrowserSlot::Ready(p)) => p.info.cdp_port,
                _ => None,
            }
        };
        let Some(port) = port else {
            return Ok(false);
        };
        let safe_target_id = validate_cdp_target_id(target_id)?;
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()
            .map_err(|e| e.to_string())?;
        let close_url = format!("http://127.0.0.1:{port}/json/close/{safe_target_id}");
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

fn validate_release_path_segment(raw: &str, label: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed != raw
        || trimmed.len() > 128
        || trimmed == "."
        || trimmed == ".."
        || trimmed.starts_with('.')
        || trimmed.ends_with(['.', ' '])
        || trimmed.contains(['/', '\\', '\0', ':'])
        || trimmed.chars().any(char::is_control)
    {
        return Err(format!("Invalid {label}: contains unsafe path characters"));
    }
    let mut comps = Path::new(trimmed).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => Ok(trimmed.to_string()),
        _ => Err(format!("Invalid {label}: must be a single path segment")),
    }
}

fn validate_cdp_target_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err("Invalid CDP targetId".to_string());
    }
    Ok(trimmed.to_string())
}

fn validate_browser_navigation_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err("Invalid browser URL".to_string());
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| "Invalid browser URL".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!(
            "Unsupported browser URL scheme '{}': only http(s) URLs are allowed",
            parsed.scheme()
        ));
    }
    Ok(parsed.to_string())
}

fn validate_preview_navigation_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("about:blank") {
        return Ok("about:blank".to_string());
    }
    validate_browser_navigation_url(trimmed)
}
fn validate_optional_browser_url(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    validate_browser_navigation_url(trimmed).map(Some)
}

fn is_reparse_or_symlink(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_type().is_symlink() || (meta.file_attributes() & 0x0400 != 0)
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn resolve_confined_uninstall_dir(runtime_root: &Path, install_dir: &Path) -> Option<PathBuf> {
    if install_dir
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return None;
    }
    let meta = std::fs::symlink_metadata(install_dir).ok()?;
    if !meta.is_dir() || is_reparse_or_symlink(&meta) {
        return None;
    }
    let root_meta = std::fs::symlink_metadata(runtime_root).ok()?;
    if !root_meta.is_dir() || is_reparse_or_symlink(&root_meta) {
        return None;
    }
    let canonical_root = dunce::canonicalize(runtime_root).ok()?;
    let (mut cursor, rel) = if let Ok(r) = install_dir.strip_prefix(runtime_root) {
        (runtime_root.to_path_buf(), r)
    } else if let Ok(r) = install_dir.strip_prefix(&canonical_root) {
        (canonical_root.clone(), r)
    } else {
        return None;
    };
    let mut segment_count = 0usize;
    for comp in rel.components() {
        match comp {
            Component::Normal(part) => {
                cursor.push(part);
                let step_meta = std::fs::symlink_metadata(&cursor).ok()?;
                if is_reparse_or_symlink(&step_meta) {
                    return None;
                }
                segment_count += 1;
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    if segment_count == 0 {
        return None;
    }
    let canonical_target = dunce::canonicalize(install_dir).ok()?;
    if canonical_target == canonical_root || !canonical_target.starts_with(&canonical_root) {
        return None;
    }
    Some(canonical_target)
}

fn apply_mirror_prefix(url: &str, mirror_prefix: Option<&str>) -> Result<String, String> {
    let trimmed_url = url.trim();
    let parsed_asset = reqwest::Url::parse(trimmed_url)
        .map_err(|_| "Invalid release asset URL: expected an https URL".to_string())?;
    if parsed_asset.scheme() != "https" || parsed_asset.host_str().is_none() {
        return Err("Invalid release asset URL: only https URLs are allowed".to_string());
    }
    let normalized_asset = parsed_asset.to_string();
    let Some(prefix) = mirror_prefix.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(normalized_asset);
    };
    let parsed = reqwest::Url::parse(prefix)
        .map_err(|_| "Invalid downloadMirrorPrefix: expected an http(s) URL".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("Invalid downloadMirrorPrefix: only http(s) URLs are allowed".to_string());
    }
    if prefix.ends_with('/') {
        Ok(format!("{prefix}{normalized_asset}"))
    } else {
        Ok(format!("{prefix}/{normalized_asset}"))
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

fn ensure_extract_path_confined(dest_root: &Path, target: &Path) -> Result<(), String> {
    let rel = target
        .strip_prefix(dest_root)
        .map_err(|_| "Archive entry escapes extraction root".to_string())?;
    let mut cursor = dest_root.to_path_buf();
    for comp in rel.components() {
        let Component::Normal(part) = comp else {
            return Err("Archive entry contains unsafe path component".to_string());
        };
        cursor.push(part);
        if let Ok(meta) = std::fs::symlink_metadata(&cursor) {
            if is_reparse_or_symlink(&meta) {
                return Err(format!(
                    "Archive extraction refused to traverse symlink: {}",
                    cursor.display()
                ));
            }
        }
    }
    Ok(())
}

const MAX_ARCHIVE_FILES: usize = 20_000;
const MAX_ARCHIVE_SINGLE_FILE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_ARCHIVE_TOTAL_BYTES: u64 = 1536 * 1024 * 1024; // 1.5 GiB

fn copy_bounded_archive_entry<R: Read, W: Write>(
    reader: &mut R,
    writer: &mut W,
    total_written: &mut u64,
    max_single_file_bytes: u64,
    max_total_bytes: u64,
) -> Result<u64, String> {
    let mut buf = [0u8; 64 * 1024];
    let mut file_written: u64 = 0;
    loop {
        let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        let chunk = n as u64;
        file_written = file_written
            .checked_add(chunk)
            .ok_or_else(|| "Archive file size overflow".to_string())?;
        if file_written > max_single_file_bytes {
            return Err(format!(
                "Archive entry exceeds single-file limit ({max_single_file_bytes} bytes)"
            ));
        }
        *total_written = total_written
            .checked_add(chunk)
            .ok_or_else(|| "Archive total extracted size overflow".to_string())?;
        if *total_written > max_total_bytes {
            return Err(format!(
                "Archive exceeds total extracted size limit ({max_total_bytes} bytes)"
            ));
        }
        writer.write_all(&buf[..n]).map_err(|e| e.to_string())?;
    }
    Ok(file_written)
}

fn extract_archive(archive_path: &Path, dest_dir: &Path) -> Result<(), String> {
    extract_archive_with_limits(
        archive_path,
        dest_dir,
        MAX_ARCHIVE_FILES,
        MAX_ARCHIVE_SINGLE_FILE_BYTES,
        MAX_ARCHIVE_TOTAL_BYTES,
    )
}

fn extract_archive_with_limits(
    archive_path: &Path,
    dest_dir: &Path,
    max_files: usize,
    max_single_file_bytes: u64,
    max_total_bytes: u64,
) -> Result<(), String> {
    std::fs::create_dir_all(dest_dir).map_err(|e| e.to_string())?;
    let canonical_dest = dunce::canonicalize(dest_dir).map_err(|e| e.to_string())?;
    let name_lower = archive_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();

    let mut file_count: usize = 0;
    let mut total_written: u64 = 0;

    if name_lower.ends_with(".zip") {
        let file = std::fs::File::open(archive_path).map_err(|e| e.to_string())?;
        let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
        if archive.len() > max_files {
            return Err(format!(
                "Archive exceeds maximum entry count ({max_files})"
            ));
        }
        for idx in 0..archive.len() {
            let mut entry = archive.by_index(idx).map_err(|e| e.to_string())?;
            if entry.is_symlink()
                || entry
                    .unix_mode()
                    .is_some_and(|mode| mode & 0o170000 == 0o120000)
            {
                return Err("Archive contains disallowed symlink entry".to_string());
            }
            let Some(enclosed) = entry.enclosed_name() else {
                return Err("Archive contains unsafe path entry".to_string());
            };
            let Some(out_path) = safe_join_extract(&canonical_dest, &enclosed) else {
                return Err("Archive entry escapes extraction directory".to_string());
            };
            ensure_extract_path_confined(&canonical_dest, &out_path)?;
            if entry.is_dir() {
                std::fs::create_dir_all(&out_path).map_err(|e| e.to_string())?;
            } else {
                if let Some(parent) = out_path.parent() {
                    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                    ensure_extract_path_confined(&canonical_dest, parent)?;
                }
                file_count += 1;
                if file_count > max_files {
                    return Err(format!(
                        "Archive exceeds maximum file count ({max_files})"
                    ));
                }
                if entry.size() > max_single_file_bytes {
                    return Err(format!(
                        "Archive entry exceeds single-file limit ({max_single_file_bytes} bytes)"
                    ));
                }
                ensure_extract_path_confined(&canonical_dest, &out_path)?;
                let mut out_file = std::fs::File::create(&out_path).map_err(|e| e.to_string())?;
                copy_bounded_archive_entry(
                    &mut entry,
                    &mut out_file,
                    &mut total_written,
                    max_single_file_bytes,
                    max_total_bytes,
                )?;
                #[cfg(unix)]
                if let Some(mode) = entry.unix_mode() {
                    use std::os::unix::fs::PermissionsExt;
                    let safe_mode = (mode & 0o755) | 0o600;
                    let _ = std::fs::set_permissions(
                        &out_path,
                        std::fs::Permissions::from_mode(safe_mode),
                    );
                }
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
            let entry_type = entry.header().entry_type();
            if entry_type.is_symlink() || entry_type.is_hard_link() {
                return Err("Tar archive contains disallowed link entry".to_string());
            }
            if !(entry_type.is_file() || entry_type.is_dir()) {
                continue;
            }
            let rel_path = entry.path().map_err(|e| e.to_string())?.into_owned();
            let Some(out_path) = safe_join_extract(&canonical_dest, &rel_path) else {
                return Err("Tar archive entry escapes extraction directory".to_string());
            };
            ensure_extract_path_confined(&canonical_dest, &out_path)?;
            if entry_type.is_dir() {
                std::fs::create_dir_all(&out_path).map_err(|e| e.to_string())?;
            } else {
                if let Some(parent) = out_path.parent() {
                    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                    ensure_extract_path_confined(&canonical_dest, parent)?;
                }
                file_count += 1;
                if file_count > max_files {
                    return Err(format!(
                        "Tar archive exceeds maximum file count ({max_files})"
                    ));
                }
                if entry.header().size().unwrap_or(0) > max_single_file_bytes {
                    return Err(format!(
                        "Tar archive entry exceeds single-file limit ({max_single_file_bytes} bytes)"
                    ));
                }
                ensure_extract_path_confined(&canonical_dest, &out_path)?;
                let mut out_file = std::fs::File::create(&out_path).map_err(|e| e.to_string())?;
                copy_bounded_archive_entry(
                    &mut entry,
                    &mut out_file,
                    &mut total_written,
                    max_single_file_bytes,
                    max_total_bytes,
                )?;
                #[cfg(unix)]
                if let Ok(mode) = entry.header().mode() {
                    use std::os::unix::fs::PermissionsExt;
                    let safe_mode = (mode & 0o755) | 0o600;
                    let _ = std::fs::set_permissions(
                        &out_path,
                        std::fs::Permissions::from_mode(safe_mode),
                    );
                }
            }
        }
        return Ok(());
    }

    Err(format!(
        "Unsupported archive format for automated extraction: {}. Please extract manually and use local import.",
        archive_path.display()
    ))
}

#[cfg(windows)]
fn cdp_port_accepting(port: u16) -> bool {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(120)).is_ok()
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
    ensure_rustls_crypto_provider();
    let client = reqwest::Client::builder()
        .no_proxy()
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
                        .filter(|s| !s.trim().is_empty())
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

    fn renderer_command(marker: &Path) -> std::process::Command {
        let mut cmd = process_manager::create_command(std::env::current_exe().unwrap());
        cmd.args([
            "--exact",
            "fingerprint_browser_runtime::tests::offline_renderer_child",
        ])
        .env("FLINT_TEST_RENDERER_PORT_FILE", marker)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
        cmd
    }

    #[test]
    fn offline_renderer_child() {
        let Some(marker) = std::env::var_os("FLINT_TEST_RENDERER_PORT_FILE") else {
            return;
        };
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        fs::write(marker, listener.local_addr().unwrap().port().to_string()).unwrap();
        // Bounded even on test failure. No connections are made to this listener:
        // rebinding it proves this particular process released its resource.
        std::thread::sleep(Duration::from_secs(60));
    }

    #[test]
    fn offline_chromium_child() {
        let Some(dir) = std::env::var_os("FLINT_TEST_BROWSER_DIR").map(PathBuf::from) else {
            return;
        };
        let _renderer = renderer_command(&dir.join(format!("renderer-{}", std::process::id())))
            .spawn()
            .unwrap();
        let Ok(port) = std::env::var("FLINT_TEST_BROWSER_PORT") else {
            // Login-mode fixture: leave the renderer alive on normal browser exit.
            let deadline = Instant::now() + Duration::from_secs(60);
            while !dir.join("exit-browser").exists() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
            return;
        };
        let port = port.parse::<u16>().unwrap();
        let listener = TcpListener::bind(("127.0.0.1", port)).unwrap();
        fs::write(
            dir.join(format!("spawned-{}", std::process::id())),
            port.to_string(),
        )
        .unwrap();
        // Hold the port without advertising a CDP endpoint until the test releases it.
        while !dir.join("release").exists() {
            std::thread::sleep(Duration::from_millis(10));
        }
        for mut stream in listener.incoming().flatten() {
            use std::io::Read;
            let mut request = [0u8; 1024];
            if stream.read(&mut request).unwrap_or(0) == 0 {
                continue;
            }
            let body = format!(r#"{{"webSocketDebuggerUrl":"ws://127.0.0.1:{port}/browser"}}"#);
            let _ = write!(
                stream,
                "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
        }
    }

    async fn launch_fixture() -> (Arc<DaemonFingerprintBrowserRuntime>, PathBuf) {
        let dir = fresh_temp_dir("profile-race");
        let config = Arc::new(ConfigStore::new(dir.join("app.json")));
        let exe = std::env::current_exe().unwrap();
        config
            .set_path(
                "ai.fingerprint_browser",
                json!({"customExecutablePath": exe}),
                &DaemonEventBus::new(4),
            )
            .await
            .unwrap();
        let mut runtime = DaemonFingerprintBrowserRuntime::new(dir, config);
        runtime.browser_command = |exe, args| {
            let flag = |name: &str| args.iter().find_map(|v| v.strip_prefix(name));
            let mut cmd = process_manager::create_command(exe);
            cmd.args([
                "--exact",
                "fingerprint_browser_runtime::tests::offline_chromium_child",
            ])
            .env("FLINT_TEST_BROWSER_DIR", flag("--user-data-dir=").unwrap())
            .env_remove("FLINT_TEST_BROWSER_PORT");
            if let Some(port) = flag("--remote-debugging-port=") {
                cmd.env("FLINT_TEST_BROWSER_PORT", port);
            }
            cmd
        };
        let profile_dir = runtime
            .profile_store()
            .user_data_dir_for(DEFAULT_FINGERPRINT_PROFILE_ID);
        (Arc::new(runtime), profile_dir)
    }

    fn launch(
        runtime: &Arc<DaemonFingerprintBrowserRuntime>,
    ) -> tokio::task::JoinHandle<LaunchResult> {
        let r = runtime.clone();
        tokio::spawn(async move {
            r.launch_profile(
                Some(DEFAULT_FINGERPRINT_PROFILE_ID),
                LaunchMode::Cdp,
                false,
                None,
            )
            .await
        })
    }

    async fn wait_for_start_and_waiter(
        r: &DaemonFingerprintBrowserRuntime,
        dir: &Path,
    ) -> RunningBrowserInstance {
        tokio::time::timeout(Duration::from_secs(8), async {
            loop {
                let instance = {
                    let slots = r.instances.lock().unwrap();
                    match slots.get(DEFAULT_FINGERPRINT_PROFILE_ID) {
                        Some(BrowserSlot::Starting {
                            attempt,
                            process: Some(p),
                        }) if attempt.result.receiver_count() >= 2
                            && dir.join(format!("spawned-{}", p.info.pid)).exists() =>
                        {
                            Some(p.info.clone())
                        }
                        _ => None,
                    }
                };
                if let Some(instance) = instance {
                    return instance;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("spawned child plus an overlapping launch")
    }

    async fn wait_for_listener(marker: &Path) -> u16 {
        tokio::time::timeout(Duration::from_secs(8), async {
            loop {
                if let Some(port) = fs::read_to_string(marker).ok().and_then(|s| s.parse().ok()) {
                    assert_eq!(
                        TcpListener::bind(("127.0.0.1", port)).unwrap_err().kind(),
                        std::io::ErrorKind::AddrInUse
                    );
                    return port;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("fixture published its listening port")
    }

    async fn wait_for_release(port: u16) {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match TcpListener::bind(("127.0.0.1", port)) {
                    Ok(_) => return,
                    Err(e) => assert_eq!(e.kind(), std::io::ErrorKind::AddrInUse),
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("managed descendant survived cleanup");
    }

    #[tokio::test]
    async fn concurrent_profile_launches_share_one_ready_process() {
        let (r, dir) = launch_fixture().await;
        let a = launch(&r);
        let b = launch(&r);
        wait_for_start_and_waiter(&r, &dir).await;
        assert!(r.prune_and_list_running().is_empty());
        fs::write(dir.join("release"), b"").unwrap();
        let first = a.await.unwrap().unwrap();
        assert!(first.ws_endpoint.is_some());
        assert_eq!(b.await.unwrap().unwrap(), first);
        assert_eq!(r.prune_and_list_running(), vec![first]);
        assert_eq!(
            fs::read_dir(&dir)
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with("spawned-"))
                .count(),
            1
        );
        r.stop_profile(DEFAULT_FINGERPRINT_PROFILE_ID).unwrap();
        fs::remove_dir_all(r.user_data_dir()).unwrap();
    }

    #[tokio::test]
    async fn stop_during_cdp_probe_reaps_child_and_cancels_waiters() {
        let (r, dir) = launch_fixture().await;
        let a = launch(&r);
        let b = launch(&r);
        let starting = wait_for_start_and_waiter(&r, &dir).await;
        let renderer = wait_for_listener(&dir.join(format!("renderer-{}", starting.pid))).await;
        assert!(r.stop_profile(DEFAULT_FINGERPRINT_PROFILE_ID).unwrap());
        let _released = TcpListener::bind(("127.0.0.1", starting.cdp_port.unwrap()))
            .expect("stopped child released its listener");
        wait_for_release(renderer).await;
        fs::write(dir.join("release"), b"").unwrap();
        let replacement = launch(&r);
        for task in [a, b] {
            let error = tokio::time::timeout(Duration::from_secs(2), task)
                .await
                .unwrap()
                .unwrap()
                .unwrap_err();
            assert!(
                error.contains("stopped") || error.contains("superseded"),
                "{error}"
            );
        }
        let ready = replacement.await.unwrap().unwrap();
        let renderer = wait_for_listener(&dir.join(format!("renderer-{}", ready.pid))).await;
        assert_eq!(r.prune_and_list_running(), vec![ready]);
        r.stop_all();
        wait_for_release(renderer).await;
        fs::remove_dir_all(r.user_data_dir()).unwrap();
    }

    #[tokio::test]
    async fn prune_reaps_orphan_renderer_and_shutdown_spares_unowned_browser() {
        let (runtime, dir) = launch_fixture().await;
        let root = runtime.user_data_dir().to_owned();
        let marker = root.join("unmanaged-browser");
        // Same executable, not spawned by this runtime. Neither a stale profile,
        // a matching process name, nor daemon shutdown grants us ownership.
        let mut external = tokio::process::Command::from(renderer_command(&marker))
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let external_port = wait_for_listener(&marker).await;
        let first = runtime
            .launch_profile(None, LaunchMode::Login, true, None)
            .await
            .unwrap();
        let orphan = wait_for_listener(&dir.join(format!("renderer-{}", first.pid))).await;
        fs::write(dir.join("exit-browser"), b"").unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while !runtime.prune_and_list_running().is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("browser root exited and was pruned");
        wait_for_release(orphan).await;
        assert!(!runtime.stop_profile(&first.profile_id).unwrap());

        fs::remove_file(dir.join("exit-browser")).unwrap();
        let next = runtime
            .launch_profile(None, LaunchMode::Login, true, None)
            .await
            .unwrap();
        let renderer = wait_for_listener(&dir.join(format!("renderer-{}", next.pid))).await;
        drop(runtime);
        wait_for_release(renderer).await;
        assert!(external.try_wait().unwrap().is_none());
        assert_eq!(wait_for_listener(&marker).await, external_port);
        external.kill().await.unwrap();
        fs::remove_dir_all(root).unwrap();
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
        let fake_chrome = install_dir.join(if cfg!(windows) {
            "chrome.exe"
        } else {
            "chrome"
        });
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
        assert!(
            resp.error.is_none(),
            "unexpected RPC error: {:?}",
            resp.error
        );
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
        let env_pairs = store
            .fingerprint_browser_runtime()
            .resolve_slipwing_env()
            .await;
        let env_map: HashMap<String, String> = env_pairs.into_iter().collect();
        assert_eq!(
            env_map
                .get("AGENT_BROWSER_EXECUTABLE_PATH")
                .map(String::as_str),
            Some(fake_chrome.to_string_lossy().as_ref())
        );
        assert_eq!(
            env_map
                .get("AGENT_DESKTOP_SPACE_CHROME")
                .map(String::as_str),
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

    #[cfg(windows)]
    #[test]
    fn offline_relaunch_stub_child() {
        let Some(dir) = std::env::var_os("FLINT_TEST_RELAUNCH_DIR").map(PathBuf::from) else {
            return;
        };
        let port = std::env::var("FLINT_TEST_BROWSER_PORT").unwrap();
        let mut cmd = process_manager::create_command(std::env::current_exe().unwrap());
        cmd.args([
            "--exact",
            "fingerprint_browser_runtime::tests::offline_chromium_child",
        ])
        .env("FLINT_TEST_BROWSER_DIR", &dir)
        .env("FLINT_TEST_BROWSER_PORT", &port)
        .env_remove("FLINT_TEST_RELAUNCH_DIR")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
        let _handoff = cmd.spawn().unwrap();
        // Stub exits cleanly (code 0) immediately after spawning the real browser child.
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn cdp_launch_survives_windows_launcher_relaunch_handoff() {
        let dir = fresh_temp_dir("win-relaunch-handoff");
        let config = Arc::new(ConfigStore::new(dir.join("app.json")));
        let exe = std::env::current_exe().unwrap();
        config
            .set_path(
                "ai.fingerprint_browser",
                json!({"customExecutablePath": exe}),
                &DaemonEventBus::new(4),
            )
            .await
            .unwrap();
        let mut runtime = DaemonFingerprintBrowserRuntime::new(dir, config);
        runtime.browser_command = |exe, args| {
            let flag = |name: &str| args.iter().find_map(|v| v.strip_prefix(name));
            let mut cmd = process_manager::create_command(exe);
            cmd.args([
                "--exact",
                "fingerprint_browser_runtime::tests::offline_relaunch_stub_child",
            ])
            .env("FLINT_TEST_RELAUNCH_DIR", flag("--user-data-dir=").unwrap())
            .env(
                "FLINT_TEST_BROWSER_PORT",
                flag("--remote-debugging-port=").unwrap(),
            );
            cmd
        };
        let profile_dir = runtime
            .profile_store()
            .user_data_dir_for(DEFAULT_FINGERPRINT_PROFILE_ID);
        fs::create_dir_all(&profile_dir).unwrap();
        fs::write(profile_dir.join("release"), b"").unwrap();

        let ready = runtime
            .launch_profile(
                Some(DEFAULT_FINGERPRINT_PROFILE_ID),
                LaunchMode::Cdp,
                false,
                None,
            )
            .await
            .expect("clean Windows launcher relaunch handoff should succeed");
        let port = ready.cdp_port.unwrap();
        assert!(ready.ws_endpoint.is_some());
        assert_eq!(runtime.prune_and_list_running(), vec![ready]);

        assert!(runtime
            .stop_profile(DEFAULT_FINGERPRINT_PROFILE_ID)
            .unwrap());
        wait_for_release(port).await;
        assert!(runtime.prune_and_list_running().is_empty());
        fs::remove_dir_all(runtime.user_data_dir()).unwrap();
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

        let (resolved_exe, version) = resolve_bundled_executable_from(Some(&fake_exe), None)
            .expect("should resolve bundled fingerprint-chromium from Electron layout");
        assert_eq!(resolved_exe, chrome_bin);
        assert_eq!(version.as_deref(), Some("150.0.7871.186"));

        let _ = fs::remove_dir_all(&app_root);
    }

    #[test]
    fn security_rejects_traversal_release_tags_malicious_urls_and_cdp_target_ids() {
        assert!(validate_release_path_segment("150.0.7871.186", "release tag").is_ok());
        for bad in [
            "..",
            ".",
            "../escape",
            "v1/../../evil",
            "foo\\bar",
            "C:evil",
            "tag\0x",
            ".hidden",
            "trailing.",
            "trailing ",
            " leading",
        ] {
            assert!(
                validate_release_path_segment(bad, "release tag").is_err(),
                "expected '{bad}' to be rejected"
            );
        }

        assert!(validate_cdp_target_id("ABCDEF0123456789-_").is_ok());
        for bad in [
            "",
            "../version",
            "id?foo=1",
            "id#frag",
            "id/close",
            "id with space",
        ] {
            assert!(
                validate_cdp_target_id(bad).is_err(),
                "expected CDP targetId '{bad}' to be rejected"
            );
        }

        assert!(validate_browser_navigation_url("https://example.com/path?a=1").is_ok());
        assert!(validate_browser_navigation_url("http://127.0.0.1:8080/").is_ok());
        assert_eq!(validate_preview_navigation_url("").unwrap(), "about:blank");
        assert_eq!(
            validate_preview_navigation_url("about:blank").unwrap(),
            "about:blank"
        );
        assert!(validate_preview_navigation_url("javascript:alert(1)").is_err());
        for bad in [
            "--gpu-launcher=calc.exe",
            "--load-extension=C:\\evil",
            "file:///C:/Windows/System32/calc.exe",
            "javascript:alert(1)",
            "chrome://settings",
            "data:text/html,<script>alert(1)</script>",
        ] {
            assert!(
                validate_browser_navigation_url(bad).is_err(),
                "expected URL '{bad}' to be rejected"
            );
        }

        assert!(
            apply_mirror_prefix("https://github.com/a/b.zip", Some("https://mirror.example"))
                .is_ok()
        );
        assert!(
            apply_mirror_prefix("https://github.com/a/b.zip", Some("file:///etc/passwd")).is_err()
        );
        assert!(
            apply_mirror_prefix("https://github.com/a/b.zip", Some("javascript:alert(1)")).is_err()
        );
        assert!(apply_mirror_prefix("http://insecure.example/a.zip", None).is_err());
        assert!(apply_mirror_prefix("file:///etc/passwd", None).is_err());
        assert!(apply_mirror_prefix("javascript:alert(1)", None).is_err());
        assert!(apply_mirror_prefix("https://github.com/a/b.zip", None).is_ok());
    }

    #[test]
    fn security_uninstall_dir_refuses_traversal_and_runtime_root() {
        let root = fresh_temp_dir("uninstall-confinement");
        let runtime_root = root.join("runtime");
        let outside = root.join("victim");
        let valid_install = runtime_root.join("150.0.7871.186");
        fs::create_dir_all(&valid_install).unwrap();
        fs::create_dir_all(&outside).unwrap();

        assert!(resolve_confined_uninstall_dir(&runtime_root, &valid_install).is_some());
        let traversal = runtime_root.join("..").join("victim");
        assert!(resolve_confined_uninstall_dir(&runtime_root, &traversal).is_none());
        assert!(resolve_confined_uninstall_dir(&runtime_root, &runtime_root).is_none());
        let parent_inside = runtime_root
            .join("150.0.7871.186")
            .join("..")
            .join("150.0.7871.186");
        assert!(resolve_confined_uninstall_dir(&runtime_root, &parent_inside).is_none());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn security_extract_archive_rejects_zip_slip_and_symlink_entries() {
        use std::io::Write as _;
        let root = fresh_temp_dir("zip-slip");
        let zip_path = root.join("evil.zip");
        let dest = root.join("out");

        {
            let file = fs::File::create(&zip_path).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            writer.start_file("../pwned.txt", opts).unwrap();
            writer.write_all(b"escaped").unwrap();
            writer.finish().unwrap();
        }
        let err = extract_archive(&zip_path, &dest).unwrap_err();
        assert!(err.contains("unsafe") || err.contains("escapes"), "{err}");
        assert!(!root.join("pwned.txt").exists());

        let symlink_zip = root.join("symlink.zip");
        {
            let file = fs::File::create(&symlink_zip).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            writer
                .add_symlink("escape-link", "/etc/passwd", opts)
                .unwrap();
            writer.finish().unwrap();
        }
        let err = extract_archive(&symlink_zip, &dest).unwrap_err();
        assert!(err.contains("symlink"), "{err}");

        let bomb_zip = root.join("bomb.zip");
        {
            let file = fs::File::create(&bomb_zip).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            writer.start_file("big.bin", opts).unwrap();
            writer.write_all(&vec![b'A'; 4096]).unwrap();
            writer.finish().unwrap();
        }
        let err = extract_archive_with_limits(&bomb_zip, &dest, 10, 1024, 2048).unwrap_err();
        assert!(err.contains("limit"), "{err}");
        let _ = fs::remove_dir_all(&root);
    }
}

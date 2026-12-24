//! Non-blocking update detection and idle-guarded upgrade helpers for built-in
//! external ACP CLIs.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures::future::join_all;
use openbitfun_core::util::errors::{OpenBitFunError, OpenBitFunResult};
use semver::Version;
use tokio::sync::RwLock;

use super::builtin_clients::{
    builtin_acp_client_preset, builtin_client_presets, BuiltinAcpClientPreset,
};
use super::config::{AcpClientConfig, AcpClientUpdateStatus, AcpUpdateVerification};
use super::requirements::{probe_configured_executable, probe_npm_global_prefix};

pub(crate) const UPDATE_CACHE_TTL_MS: u64 = 12 * 60 * 60 * 1000;
pub(crate) const REGISTRY_FETCH_TIMEOUT: Duration = Duration::from_secs(5);
pub(crate) const NPM_REGISTRY_BASE_URL: &str = "https://registry.npmjs.org";

const RUNTIME_VERSION_LABELS: &[&str] = &[
    "node", "nodejs", "node.js", "bun", "v8", "npm", "npx", "deno", "python", "python3", "rust",
    "rustc", "go", "java", "electron", "chromium", "openssl",
];

#[derive(Debug, Clone)]
struct CachedUpdateCheck {
    checked_at_ms: u64,
    statuses: Vec<AcpClientUpdateStatus>,
}

/// In-memory 12-hour cache with monotonic generation fencing so stale in-flight
/// checks cannot overwrite newer config edits, upgrades, or forced refreshes.
#[derive(Default)]
pub(crate) struct UpdateCache {
    generation: AtomicU64,
    inner: RwLock<Option<CachedUpdateCheck>>,
}

impl UpdateCache {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn current_generation(&self) -> u64 {
        self.generation.load(AtomicOrdering::SeqCst)
    }

    pub(crate) fn bump_generation(&self) -> u64 {
        self.generation
            .fetch_add(1, AtomicOrdering::SeqCst)
            .wrapping_add(1)
    }

    pub(crate) async fn get_if_fresh(&self, now_ms: u64) -> Option<Vec<AcpClientUpdateStatus>> {
        let guard = self.inner.read().await;
        let cached = guard.as_ref()?;
        if now_ms.saturating_sub(cached.checked_at_ms) < UPDATE_CACHE_TTL_MS {
            Some(cached.statuses.clone())
        } else {
            None
        }
    }

    /// Commits statuses only if no newer invalidation or forced refresh occurred
    /// while the network check was in flight.
    pub(crate) async fn set_if_generation(
        &self,
        expected_gen: u64,
        checked_at_ms: u64,
        statuses: Vec<AcpClientUpdateStatus>,
    ) -> bool {
        let mut guard = self.inner.write().await;
        if self.generation.load(AtomicOrdering::SeqCst) != expected_gen {
            return false;
        }
        *guard = Some(CachedUpdateCheck {
            checked_at_ms,
            statuses,
        });
        true
    }

    pub(crate) async fn invalidate(&self) {
        let mut guard = self.inner.write().await;
        self.bump_generation();
        *guard = None;
    }
}

pub(crate) fn current_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

/// Strictly parses a semver string after optionally stripping a single leading `v`/`V`.
/// Rejects partial versions (e.g. `1.2`), wildcards (`1.2.x`), and arbitrary labels.
pub(crate) fn parse_strict_semver(raw: &str) -> Option<Version> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    Version::parse(normalized).ok()
}

fn is_runtime_label(token: &str) -> bool {
    let cleaned = token
        .trim_matches(|c: char| matches!(c, '(' | ')' | '[' | ']' | ',' | ';' | ':'))
        .to_ascii_lowercase();
    RUNTIME_VERSION_LABELS.iter().any(|label| cleaned == *label)
}

/// Extracts the first strict semver token from the first non-empty line of a CLI
/// `--version` output while ignoring versions tagged as runtime dependencies
/// (e.g. `node v22.1.0`, `bun/1.2.0`).
pub(crate) fn extract_semver_from_version_output(output: &str) -> Option<String> {
    let first_line = output.lines().map(str::trim).find(|line| !line.is_empty())?;
    let tokens: Vec<&str> = first_line.split_whitespace().collect();
    for (idx, raw_token) in tokens.iter().enumerate() {
        let cleaned = raw_token.trim_matches(|c: char| matches!(c, '(' | ')' | '[' | ']' | ',' | ';' | ':'));
        if idx > 0 && is_runtime_label(tokens[idx - 1]) {
            continue;
        }
        if let Some(version) = parse_strict_semver(cleaned) {
            return Some(version.to_string());
        }
        if let Some((prefix, suffix)) = cleaned.rsplit_once('/') {
            if !is_runtime_label(prefix) {
                if let Some(version) = parse_strict_semver(suffix) {
                    return Some(version.to_string());
                }
            }
        }
    }
    None
}

/// Returns `true` strictly when both versions are valid SemVer 2.0.0 and
/// `latest` has strictly higher precedence than `installed` (`+build` metadata
/// is ignored per SemVer 2.0.0 §10). Any invalid input fails safe to `false`.
pub(crate) fn is_update_available(installed: &str, latest: &str) -> bool {
    let (Some(cur), Some(lat)) = (parse_strict_semver(installed), parse_strict_semver(latest))
    else {
        return false;
    };
    lat.cmp_precedence(&cur) == Ordering::Greater
}

fn normalize_canonical_path(path: &Path) -> Option<String> {
    let resolved = std::fs::canonicalize(path).ok()?;
    let mut text = resolved.to_string_lossy().replace('\\', "/");
    if let Some(stripped) = text.strip_prefix("//?/") {
        text = stripped.to_string();
    }
    while text.len() > 1 && text.ends_with('/') {
        text.pop();
    }
    if cfg!(windows) {
        text.make_ascii_lowercase();
    }
    Some(text)
}

fn canonical_path_starts_with(candidate: &Path, dir: &Path) -> bool {
    let (Some(cand), Some(base)) = (
        normalize_canonical_path(candidate),
        normalize_canonical_path(dir),
    ) else {
        return false;
    };
    if cand == base {
        return true;
    }
    cand.strip_prefix(&base)
        .is_some_and(|rest| rest.starts_with('/'))
}

fn find_npm_global_package_dir(prefix: &Path, package_name: &str) -> Option<PathBuf> {
    let candidates = [
        prefix.join("lib").join("node_modules"),
        prefix.join("node_modules"),
    ];
    for root in candidates {
        let mut pkg_dir = root;
        for segment in package_name.split('/') {
            if segment.is_empty() || segment == "." || segment == ".." {
                return None;
            }
            pkg_dir.push(segment);
        }
        let pkg_json = pkg_dir.join("package.json");
        let Ok(raw) = std::fs::read_to_string(&pkg_json) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        if parsed.get("name").and_then(|v| v.as_str()) == Some(package_name) {
            return Some(pkg_dir);
        }
    }
    None
}

fn shim_references_npm_package(exe_path: &Path, package_name: &str) -> bool {
    const MAX_SHIM_BYTES: u64 = 64 * 1024;
    let Ok(meta) = std::fs::metadata(exe_path) else {
        return false;
    };
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_SHIM_BYTES {
        return false;
    }
    let Ok(bytes) = std::fs::read(exe_path) else {
        return false;
    };
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return false;
    };
    let ext = exe_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());
    let looks_like_npm_shim = matches!(ext.as_deref(), Some("cmd" | "bat" | "ps1"))
        || text.starts_with("#!/bin/sh")
        || text.starts_with("#!/usr/bin/env")
        || text.starts_with("@ECHO")
        || text.starts_with("@echo")
        || text.contains("basedir=");
    if !looks_like_npm_shim {
        return false;
    }
    let normalized = text.replace('\\', "/");
    let needle = format!("node_modules/{package_name}/");
    if cfg!(windows) {
        normalized
            .to_ascii_lowercase()
            .contains(&needle.to_ascii_lowercase())
    } else {
        normalized.contains(&needle)
    }
}

/// Checks whether `exe_path` genuinely belongs to `package_name` installed under
/// the active `npm prefix -g` directory:
/// 1. `<prefix>/(lib/)?node_modules/<package_name>/package.json` exists with
///    matching `"name"`.
/// 2. Either `canonicalize(exe_path)` resolves inside that package directory
///    (Unix symlink / direct package bin), OR `exe_path` is an npm shim under
///    the canonical prefix that explicitly dispatches into
///    `node_modules/<package_name>/`.
///
/// Unrelated binaries sharing `/usr/local/bin` (e.g. Homebrew or manual copies)
/// and paths that cannot be canonicalized return `false`.
pub(crate) fn is_npm_global_managed_executable(
    exe_path: &Path,
    package_name: &str,
    npm_global_prefix: Option<&Path>,
) -> bool {
    let Some(prefix) = npm_global_prefix else {
        return false;
    };
    let Some(pkg_dir) = find_npm_global_package_dir(prefix, package_name) else {
        return false;
    };
    if canonical_path_starts_with(exe_path, &pkg_dir) {
        return true;
    }
    canonical_path_starts_with(exe_path, prefix)
        && shim_references_npm_package(exe_path, package_name)
}

/// Determines whether an installed built-in CLI may be safely auto-updated via
/// `npm install -g`. Custom overridden commands or binaries whose ownership
/// cannot be traced to the npm global package downgrade to manual instructions
/// (`can_auto_update = false`).
pub(crate) fn can_auto_update_installed_cli(
    preset: &BuiltinAcpClientPreset,
    config: Option<&AcpClientConfig>,
    exe_path: Option<&Path>,
    npm_global_prefix: Option<&Path>,
) -> bool {
    if !preset.can_auto_update {
        return false;
    }
    let Some(package_name) = preset.update_package else {
        return false;
    };
    if preset.adapter_package.is_none() {
        if let Some(cfg) = config {
            let trimmed = cfg.command.trim();
            if !trimmed.is_empty() && trimmed != preset.tool_command {
                return false;
            }
        }
    }
    let Some(exe_path) = exe_path else {
        return false;
    };
    is_npm_global_managed_executable(exe_path, package_name, npm_global_prefix)
}

pub(crate) use super::config::AcpUpdateVerification as PostUpdateVerification;

/// Verifies after `npm install -g <pkg>@latest` that the active CLI binary on
/// PATH genuinely upgraded:
/// - Confirmed latest (`error.is_none()`, `latest_version == Some(lat)`,
///   `installed >= lat`) -> `Ok(AcpUpdateVerification::ConfirmedLatest)`.
/// - Registry unavailable (`error.is_some()` or `latest_version.is_none()`):
///   succeeds ONLY if local version strictly advanced past `previous_version`;
///   never treats `update_available == false` on registry error as success.
/// - Partial upgrade (`prev < installed < latest`) or unchanged/shadowed binary
///   (`installed < latest`) -> explicit `Err(...)`.
pub(crate) fn verify_post_update_version(
    client_id: &str,
    previous_version: Option<&str>,
    new_status: &AcpClientUpdateStatus,
) -> OpenBitFunResult<AcpUpdateVerification> {
    let Some(installed_after) = new_status
        .installed_version
        .as_deref()
        .filter(|v| parse_strict_semver(v).is_some())
    else {
        return Err(OpenBitFunError::service(format!(
            "Updated npm package for '{client_id}', but failed to verify a valid installed CLI version on PATH"
        )));
    };
    let advanced =
        previous_version.is_some_and(|prev| is_update_available(prev, installed_after));

    if new_status.error.is_some() || new_status.latest_version.is_none() {
        if advanced {
            return Ok(AcpUpdateVerification::AdvancedUnverifiedRegistry);
        }
        let reason = new_status
            .error
            .as_deref()
            .unwrap_or("latest version could not be fetched from registry");
        return Err(OpenBitFunError::service(format!(
            "npm install completed for '{client_id}' (active CLI v{installed_after}), but upgrade could not be verified: {reason}"
        )));
    }

    let latest = new_status
        .latest_version
        .as_deref()
        .expect("checked is_some above");
    if !is_update_available(installed_after, latest) {
        return Ok(AcpUpdateVerification::ConfirmedLatest);
    }

    if advanced {
        return Err(OpenBitFunError::service(format!(
            "Updated '{client_id}' to v{installed_after}, but registry still reports newer v{latest}; check PATH or package registry mirror"
        )));
    }

    Err(OpenBitFunError::service(format!(
        "npm install completed for '{client_id}', but the active CLI on PATH is still v{installed_after} instead of v{latest}; another installation earlier in PATH may be shadowing it"
    )))
}

/// Enforces whitelist, auto-update eligibility, and active-session idle guard
/// before allowing an in-place npm upgrade.
pub(crate) fn guard_client_update_eligibility(
    client_id: &str,
    active_activity_count: usize,
) -> OpenBitFunResult<&'static BuiltinAcpClientPreset> {
    let preset = builtin_acp_client_preset(client_id).ok_or_else(|| {
        OpenBitFunError::config(format!(
            "ACP client '{client_id}' is not a built-in client eligible for automatic update"
        ))
    })?;
    if !preset.can_auto_update {
        return Err(OpenBitFunError::config(format!(
            "ACP client '{client_id}' is self-managed and cannot be upgraded automatically"
        )));
    }
    if preset.update_package.is_none() {
        return Err(OpenBitFunError::config(format!(
            "ACP client '{client_id}' does not define an automatic update package"
        )));
    }
    if active_activity_count > 0 {
        return Err(OpenBitFunError::validation(format!(
            "ACP client '{client_id}' currently has {active_activity_count} active session(s); wait until idle before updating"
        )));
    }
    Ok(preset)
}

#[derive(Debug, Clone)]
pub(crate) struct InstalledCliTarget {
    pub(crate) id: &'static str,
    pub(crate) tool_command: String,
    pub(crate) package: &'static str,
    pub(crate) installed_version: Option<String>,
    pub(crate) can_auto_update: bool,
    pub(crate) update_command: Option<String>,
}

pub(crate) async fn fetch_npm_latest_version(
    client: &reqwest::Client,
    base_url: &str,
    package: &str,
    timeout: Duration,
) -> Result<String, String> {
    let url = format!("{}/{package}/latest", base_url.trim_end_matches('/'));
    let response = client
        .get(&url)
        .header(reqwest::header::ACCEPT, "application/json")
        .timeout(timeout)
        .send()
        .await
        .map_err(|err| format!("Registry request failed: {err}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Registry returned HTTP {}",
            response.status().as_u16()
        ));
    }
    let body: serde_json::Value = response
        .json()
        .await
        .map_err(|err| format!("Invalid registry JSON: {err}"))?;
    body.get("version")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string)
        .ok_or_else(|| "Registry response missing version field".to_string())
}

/// Checks updates concurrently for installed targets using a caller-captured
/// `generation` (captured BEFORE loading config / slow local probing) so any
/// intervening config edit, upgrade, or forced refresh prevents stale writes.
pub(crate) async fn check_targets_with_cache_at_generation(
    cache: &UpdateCache,
    targets: Vec<InstalledCliTarget>,
    base_url: &str,
    timeout: Duration,
    now_ms: u64,
    generation: u64,
    force: bool,
) -> Vec<AcpClientUpdateStatus> {
    if !force {
        if let Some(cached) = cache.get_if_fresh(now_ms).await {
            return cached;
        }
    }

    let statuses = fetch_targets_uncached(targets, base_url, timeout, now_ms).await;
    cache
        .set_if_generation(generation, now_ms, statuses.clone())
        .await;
    statuses
}

/// Convenience wrapper for callers/tests that do not perform a separate config
/// load or slow local probe before invoking the check.
#[cfg(test)]
pub(crate) async fn check_targets_with_cache(
    cache: &UpdateCache,
    targets: Vec<InstalledCliTarget>,
    base_url: &str,
    timeout: Duration,
    now_ms: u64,
    force: bool,
) -> Vec<AcpClientUpdateStatus> {
    if !force {
        if let Some(cached) = cache.get_if_fresh(now_ms).await {
            return cached;
        }
    }
    let generation = if force {
        cache.bump_generation()
    } else {
        cache.current_generation()
    };
    check_targets_with_cache_at_generation(
        cache, targets, base_url, timeout, now_ms, generation, force,
    )
    .await
}

async fn fetch_targets_uncached(
    targets: Vec<InstalledCliTarget>,
    base_url: &str,
    timeout: Duration,
    now_ms: u64,
) -> Vec<AcpClientUpdateStatus> {
    openbitfun_services_core::tls_provider::ensure_ring_crypto_provider();
    let http_client = reqwest::Client::builder().timeout(timeout).build();
    let futures = targets.into_iter().map(|target| {
        let http_client = http_client.as_ref().ok().cloned();
        let base_url = base_url.to_string();
        async move {
            let installed_semver = target
                .installed_version
                .as_deref()
                .and_then(extract_semver_from_version_output);
            let fetched = match http_client {
                Some(client) => {
                    fetch_npm_latest_version(&client, &base_url, target.package, timeout).await
                }
                None => Err("HTTP client unavailable".to_string()),
            };
            match fetched {
                Ok(latest) => {
                    let update_available = installed_semver
                        .as_deref()
                        .is_some_and(|cur| is_update_available(cur, &latest));
                    AcpClientUpdateStatus {
                        id: target.id.to_string(),
                        tool_command: target.tool_command,
                        installed_version: installed_semver.or(target.installed_version),
                        latest_version: Some(latest),
                        update_available,
                        can_auto_update: target.can_auto_update,
                        update_command: target.update_command,
                        checked_at: now_ms,
                        error: None,
                        verification: None,
                    }
                }
                Err(error) => AcpClientUpdateStatus {
                    id: target.id.to_string(),
                    tool_command: target.tool_command,
                    installed_version: installed_semver.or(target.installed_version),
                    latest_version: None,
                    update_available: false,
                    can_auto_update: target.can_auto_update,
                    update_command: target.update_command,
                    checked_at: now_ms,
                    error: Some(error),
                    verification: None,
                },
            }
        }
    });

    let mut statuses = join_all(futures).await;
    statuses.sort_by(|a, b| a.id.cmp(&b.id));
    statuses
}

/// Probes all built-in updatable CLIs locally using a `generation` captured
/// BEFORE config loading and probing, then checks npm registry only for the
/// ones actually installed on this host.
pub(crate) async fn check_local_builtin_updates_at_generation(
    cache: &UpdateCache,
    configs: &HashMap<String, AcpClientConfig>,
    generation: u64,
    force: bool,
) -> Vec<AcpClientUpdateStatus> {
    let now_ms = current_unix_ms();
    if !force {
        if let Some(cached) = cache.get_if_fresh(now_ms).await {
            return cached;
        }
    }

    let npm_global_prefix: Option<PathBuf> = probe_npm_global_prefix().await;
    let npm_prefix_ref = npm_global_prefix.as_deref();

    let probe_futs = builtin_client_presets()
        .iter()
        .filter_map(|preset| {
            let package = preset.update_package?;
            let config = configs.get(preset.id);
            let tool_command = if preset.adapter_package.is_none() {
                config
                    .map(|cfg| cfg.command.as_str())
                    .unwrap_or(preset.tool_command)
            } else {
                preset.tool_command
            }
            .to_string();
            let env = config.map(|cfg| &cfg.env);
            Some(async move {
                let probe = probe_configured_executable(&tool_command, env, false).await;
                if !probe.installed {
                    return None;
                }
                let exe_path = probe.path.as_deref().map(Path::new);
                let can_auto_update =
                    can_auto_update_installed_cli(preset, config, exe_path, npm_prefix_ref);
                Some(InstalledCliTarget {
                    id: preset.id,
                    tool_command,
                    package,
                    installed_version: probe.version,
                    can_auto_update,
                    update_command: preset.update_command_hint.map(ToString::to_string),
                })
            })
        })
        .collect::<Vec<_>>();

    let targets = join_all(probe_futs).await.into_iter().flatten().collect();
    check_targets_with_cache_at_generation(
        cache,
        targets,
        NPM_REGISTRY_BASE_URL,
        REGISTRY_FETCH_TIMEOUT,
        now_ms,
        generation,
        force,
    )
    .await
}

/// Probes and checks npm registry ONLY for a single built-in `client_id`
/// within the caller's remaining deadline budget (used after in-place upgrades
/// so unrelated slow CLIs are never re-probed).
pub(crate) async fn check_single_builtin_update(
    configs: &HashMap<String, AcpClientConfig>,
    client_id: &str,
    budget: Duration,
) -> OpenBitFunResult<AcpClientUpdateStatus> {
    let preset = builtin_acp_client_preset(client_id).ok_or_else(|| {
        OpenBitFunError::config(format!("ACP client '{client_id}' is not a built-in client"))
    })?;
    let package = preset.update_package.ok_or_else(|| {
        OpenBitFunError::config(format!(
            "ACP client '{client_id}' does not define an update package"
        ))
    })?;
    let config = configs.get(preset.id);
    let tool_command = if preset.adapter_package.is_none() {
        config
            .map(|cfg| cfg.command.as_str())
            .unwrap_or(preset.tool_command)
    } else {
        preset.tool_command
    }
    .to_string();
    let env = config.map(|cfg| &cfg.env);

    let started = tokio::time::Instant::now();
    let (npm_global_prefix, probe) = tokio::time::timeout(budget, async {
        tokio::join!(
            probe_npm_global_prefix(),
            probe_configured_executable(&tool_command, env, false)
        )
    })
    .await
    .map_err(|_| {
        OpenBitFunError::Timeout(format!(
            "Timed out re-probing ACP client '{client_id}' after update"
        ))
    })?;

    if !probe.installed {
        return Err(OpenBitFunError::service(format!(
            "ACP client '{client_id}' could not be re-probed after update"
        )));
    }
    let exe_path = probe.path.as_deref().map(Path::new);
    let can_auto_update =
        can_auto_update_installed_cli(preset, config, exe_path, npm_global_prefix.as_deref());
    let target = InstalledCliTarget {
        id: preset.id,
        tool_command,
        package,
        installed_version: probe.version,
        can_auto_update,
        update_command: preset.update_command_hint.map(ToString::to_string),
    };

    let remaining = budget
        .checked_sub(started.elapsed())
        .filter(|d| !d.is_zero())
        .ok_or_else(|| {
            OpenBitFunError::Timeout(format!(
                "Timed out verifying ACP client '{client_id}' after update"
            ))
        })?;
    let fetch_timeout = remaining.min(REGISTRY_FETCH_TIMEOUT);
    let now_ms = current_unix_ms();
    let mut statuses =
        fetch_targets_uncached(vec![target], NPM_REGISTRY_BASE_URL, fetch_timeout, now_ms).await;
    statuses.pop().ok_or_else(|| {
        OpenBitFunError::service(format!(
            "ACP client '{client_id}' returned no post-update status"
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_mock_registry(
        response_body: &'static str,
        status_line: &'static str,
        delay: Duration,
    ) -> (String, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock registry");
        let addr = listener.local_addr().expect("mock addr");
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_task = Arc::clone(&hits);
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let hits = Arc::clone(&hits_task);
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    let _ = socket.read(&mut buf).await;
                    hits.fetch_add(1, Ordering::SeqCst);
                    if !delay.is_zero() {
                        tokio::time::sleep(delay).await;
                    }
                    let reply = format!(
                        "{status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        response_body.len(),
                        response_body
                    );
                    let _ = socket.write_all(reply.as_bytes()).await;
                    let _ = socket.shutdown().await;
                });
            }
        });
        (format!("http://{addr}"), hits)
    }

    #[test]
    fn semver_comparison_handles_prefixes_prereleases_build_metadata_and_invalid_inputs() {
        assert!(is_update_available("1.0.0", "1.0.1"));
        assert!(is_update_available("v1.0.0", "V1.2.0"));
        assert!(!is_update_available("1.2.0", "1.2.0"));
        assert!(!is_update_available("2.0.0", "1.9.9"));

        // +build metadata must NOT trigger false updates per SemVer 2.0.0 §10.
        assert!(!is_update_available("1.2.3+1", "1.2.3+2"));
        assert!(!is_update_available("1.2.3+build.a", "1.2.3+build.b"));
        assert!(is_update_available("1.2.3+1", "1.2.4+0"));

        assert!(is_update_available("1.0.0-alpha.1", "1.0.0-alpha.2"));
        assert!(is_update_available("1.0.0-beta.1", "1.0.0"));
        assert!(!is_update_available("1.0.0", "1.0.0-rc.1"));

        // Invalid or partial formats must fail safe to false.
        assert!(!is_update_available("", "1.0.0"));
        assert!(!is_update_available("unknown", "1.0.0"));
        assert!(!is_update_available("1.2", "1.2.1"));
        assert!(!is_update_available("1.2.0", "latest"));
        assert!(!is_update_available("1.2.x", "1.2.5"));
    }

    #[test]
    fn extracts_semver_from_first_line_and_ignores_runtime_versions() {
        assert_eq!(
            extract_semver_from_version_output("claude 1.2.3 (Claude Code)").as_deref(),
            Some("1.2.3")
        );
        assert_eq!(
            extract_semver_from_version_output("v0.42.1-beta.2").as_deref(),
            Some("0.42.1-beta.2")
        );
        assert_eq!(
            extract_semver_from_version_output("opencode/2.0.0 linux-x64").as_deref(),
            Some("2.0.0")
        );
        // Must not mistake runtime versions (Node/Bun) for the CLI version.
        assert_eq!(
            extract_semver_from_version_output("claude dev-build (node v22.1.0)"),
            None
        );
        assert_eq!(
            extract_semver_from_version_output("custom-cli\nNode.js v22.5.0"),
            None
        );
        assert_eq!(extract_semver_from_version_output("not a version"), None);
    }

    #[test]
    fn npm_global_ownership_requires_real_package_ownership_not_just_prefix_dir() {
        let dir = tempfile::tempdir().expect("tempdir");
        let npm_prefix = dir.path().join("npm-global");
        let npm_bin = npm_prefix.join("bin");
        let pkg_dir = npm_prefix
            .join("lib")
            .join("node_modules")
            .join("opencode-ai");
        let pkg_bin_dir = pkg_dir.join("bin");
        let custom_dir = dir.path().join("homebrew").join("bin");
        std::fs::create_dir_all(&npm_bin).unwrap();
        std::fs::create_dir_all(&pkg_bin_dir).unwrap();
        std::fs::create_dir_all(&custom_dir).unwrap();

        std::fs::write(
            pkg_dir.join("package.json"),
            r#"{"name":"opencode-ai","version":"1.0.0"}"#,
        )
        .unwrap();
        let pkg_entry = pkg_bin_dir.join("opencode.js");
        std::fs::write(&pkg_entry, b"#!/usr/bin/env node\n").unwrap();

        // 1. Fake empty binary inside <prefix>/bin (e.g. Homebrew or manual binary in /usr/local/bin)
        //    must NOT be treated as npm-managed even when package.json exists in node_modules.
        let fake_empty_in_prefix = npm_bin.join("opencode");
        std::fs::write(&fake_empty_in_prefix, b"").unwrap();
        let preset = builtin_acp_client_preset("opencode").expect("opencode");
        assert!(
            !can_auto_update_installed_cli(
                preset,
                None,
                Some(&fake_empty_in_prefix),
                Some(&npm_prefix),
            ),
            "fake empty file inside <prefix>/bin must not pass ownership check"
        );

        // 2. Real entry inside node_modules/<pkg> passes ownership check.
        assert!(can_auto_update_installed_cli(
            preset,
            None,
            Some(&pkg_entry),
            Some(&npm_prefix),
        ));

        // 3. Valid npm shim under <prefix> pointing to node_modules/opencode-ai/ passes.
        let valid_shim = npm_prefix.join("opencode.cmd");
        std::fs::write(
            &valid_shim,
            "@ECHO off\r\n\"%~dp0\\node_modules\\opencode-ai\\bin\\opencode.js\" %*\r\n",
        )
        .unwrap();
        assert!(can_auto_update_installed_cli(
            preset,
            None,
            Some(&valid_shim),
            Some(&npm_prefix),
        ));

        // 4. Shim pointing to a DIFFERENT package must be rejected.
        let wrong_pkg_shim = npm_prefix.join("opencode-wrong.cmd");
        std::fs::write(
            &wrong_pkg_shim,
            "@ECHO off\r\n\"%~dp0\\node_modules\\other-pkg\\bin\\opencode.js\" %*\r\n",
        )
        .unwrap();
        assert!(!can_auto_update_installed_cli(
            preset,
            None,
            Some(&wrong_pkg_shim),
            Some(&npm_prefix),
        ));

        // 5. Non-npm binary outside prefix downgrades to manual instructions.
        let custom_exe = custom_dir.join("opencode");
        std::fs::write(&custom_exe, b"#!/bin/sh\n").unwrap();
        assert!(!can_auto_update_installed_cli(
            preset,
            None,
            Some(&custom_exe),
            Some(&npm_prefix),
        ));

        // 6. Non-existent path (canonicalize fails) must NOT fall back to raw string matching.
        let missing_in_prefix = npm_bin.join("does-not-exist");
        assert!(!can_auto_update_installed_cli(
            preset,
            None,
            Some(&missing_in_prefix),
            Some(&npm_prefix),
        ));

        // 7. Missing npm global prefix downgrades to manual instructions.
        assert!(!can_auto_update_installed_cli(
            preset,
            None,
            Some(&pkg_entry),
            None,
        ));

        // 8. Custom overridden command downgrades to manual instructions.
        let custom_cfg = AcpClientConfig {
            name: None,
            command: "/opt/custom/opencode".to_string(),
            args: vec!["acp".to_string()],
            env: HashMap::new(),
            gemini_dir: None,
            default_model: None,
            enabled: true,
            readonly: false,
            subagent: Default::default(),
            permission_mode: Default::default(),
        };
        assert!(!can_auto_update_installed_cli(
            preset,
            Some(&custom_cfg),
            Some(&pkg_entry),
            Some(&npm_prefix),
        ));

        // 9. Scoped package (@openai/codex) with matching package.json & real entry passes.
        let codex_pkg_dir = npm_prefix
            .join("node_modules")
            .join("@openai")
            .join("codex");
        std::fs::create_dir_all(&codex_pkg_dir).unwrap();
        std::fs::write(
            codex_pkg_dir.join("package.json"),
            r#"{"name":"@openai/codex","version":"1.0.0"}"#,
        )
        .unwrap();
        let codex_shim = npm_prefix.join("codex.cmd");
        std::fs::write(
            &codex_shim,
            "@ECHO off\r\n\"%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n",
        )
        .unwrap();
        let codex_preset = builtin_acp_client_preset("codex").expect("codex");
        assert!(can_auto_update_installed_cli(
            codex_preset,
            None,
            Some(&codex_shim),
            Some(&npm_prefix),
        ));
    }

    #[test]
    fn post_update_version_verification_handles_latest_partial_shadowed_and_registry_errors() {
        let base = AcpClientUpdateStatus {
            id: "codex".to_string(),
            tool_command: "codex".to_string(),
            installed_version: Some("1.0.0".to_string()),
            latest_version: Some("1.2.0".to_string()),
            update_available: true,
            can_auto_update: true,
            update_command: Some("npm install -g @openai/codex@latest".to_string()),
            checked_at: 2000,
            error: None,
            verification: None,
        };
        // 1. Unchanged / shadowed binary rejected.
        assert!(verify_post_update_version("codex", Some("1.0.0"), &base).is_err());

        // 2. Fully upgraded to latest succeeds as ConfirmedLatest.
        let upgraded = AcpClientUpdateStatus {
            installed_version: Some("1.2.0".to_string()),
            update_available: false,
            ..base.clone()
        };
        assert_eq!(
            verify_post_update_version("codex", Some("1.0.0"), &upgraded).unwrap(),
            PostUpdateVerification::ConfirmedLatest
        );

        // 3. Partial upgrade (1.0.0 -> 1.1.0 while latest is 1.2.0) is rejected so
        //    backend and frontend agree it did not reach latest.
        let partially_advanced = AcpClientUpdateStatus {
            installed_version: Some("1.1.0".to_string()),
            latest_version: Some("1.2.0".to_string()),
            update_available: true,
            ..base.clone()
        };
        let partial_err = verify_post_update_version("codex", Some("1.0.0"), &partially_advanced)
            .expect_err("partial upgrade must not report unqualified success");
        assert!(partial_err.to_string().contains("1.1.0"));
        assert!(partial_err.to_string().contains("1.2.0"));

        // 4. Registry failure with unchanged version (`update_available == false` because
        //    latest is None) must NEVER be treated as upgrade success!
        let registry_err_unchanged = AcpClientUpdateStatus {
            installed_version: Some("1.0.0".to_string()),
            latest_version: None,
            update_available: false,
            error: Some("Registry request failed: timed out".to_string()),
            ..base.clone()
        };
        let unverified_err =
            verify_post_update_version("codex", Some("1.0.0"), &registry_err_unchanged)
                .expect_err("registry failure with unchanged version must fail verification");
        assert!(unverified_err.to_string().contains("could not be verified"));

        // 5. Registry failure when local CLI version strictly advanced past previous succeeds
        //    as AdvancedUnverifiedRegistry.
        let registry_err_advanced = AcpClientUpdateStatus {
            installed_version: Some("1.2.0".to_string()),
            latest_version: None,
            update_available: false,
            error: Some("Registry request failed: offline".to_string()),
            ..base
        };
        assert_eq!(
            verify_post_update_version("codex", Some("1.0.0"), &registry_err_advanced).unwrap(),
            PostUpdateVerification::AdvancedUnverifiedRegistry
        );
    }

    #[test]
    fn update_guard_enforces_whitelist_auto_update_and_idle_sessions() {
        for id in ["claude-code", "codex", "opencode", "dsh"] {
            let preset = guard_client_update_eligibility(id, 0).expect(id);
            assert!(preset.can_auto_update);
            assert!(preset.update_package.is_some());
        }

        let busy_err = guard_client_update_eligibility("codex", 2)
            .err()
            .expect("busy client should be rejected");
        assert!(busy_err.to_string().contains("2 active session"));

        for id in ["omp", "antigravity", "cursor", "freehand"] {
            assert!(
                guard_client_update_eligibility(id, 0).is_err(),
                "{id} must not allow auto update"
            );
        }

        for id in ["@evil/pkg", "custom-agent", "codex@1.0.0"] {
            assert!(
                guard_client_update_eligibility(id, 0).is_err(),
                "{id} must be rejected"
            );
        }
    }

    #[tokio::test]
    async fn cache_generation_prevents_stale_check_from_overwriting_newer_state() {
        let cache = UpdateCache::new();
        let old_gen = cache.current_generation();
        // Simulate config edit / upgrade invalidating cache while old check was in flight.
        cache.invalidate().await;
        let new_gen = cache.current_generation();
        assert!(new_gen > old_gen);

        let stale = vec![AcpClientUpdateStatus {
            id: "codex".to_string(),
            tool_command: "codex".to_string(),
            installed_version: Some("1.0.0".to_string()),
            latest_version: Some("2.0.0".to_string()),
            update_available: true,
            can_auto_update: true,
            update_command: None,
            checked_at: 100,
            error: None,
            verification: None,
        }];
        let committed_stale = cache.set_if_generation(old_gen, 100, stale).await;
        assert!(!committed_stale, "stale generation must not commit");
        assert!(cache.get_if_fresh(150).await.is_none());

        let fresh = vec![AcpClientUpdateStatus {
            id: "codex".to_string(),
            tool_command: "codex".to_string(),
            installed_version: Some("2.0.0".to_string()),
            latest_version: Some("2.0.0".to_string()),
            update_available: false,
            can_auto_update: true,
            update_command: None,
            checked_at: 200,
            error: None,
            verification: None,
        }];
        assert!(cache.set_if_generation(new_gen, 200, fresh.clone()).await);
        assert_eq!(cache.get_if_fresh(250).await, Some(fresh));
    }

    #[tokio::test]
    async fn slow_probe_generation_captured_early_cannot_overwrite_upgrade_cache() {
        let (base_url, _) =
            spawn_mock_registry(r#"{"version":"2.0.0"}"#, "HTTP/1.1 200 OK", Duration::ZERO).await;
        let cache = UpdateCache::new();

        // Caller captures generation BEFORE slow config load / local probing begins.
        let pre_probe_gen = cache.current_generation();

        // While the slow local probe was running, an upgrade completed, invalidated
        // the cache (bumping generation), and a newer check populated v2.0.0.
        cache.invalidate().await;
        let upgraded_gen = cache.current_generation();
        let fresh_after_upgrade = check_targets_with_cache_at_generation(
            &cache,
            vec![InstalledCliTarget {
                id: "codex",
                tool_command: "codex".to_string(),
                package: "@openai/codex",
                installed_version: Some("2.0.0".to_string()),
                can_auto_update: true,
                update_command: Some("npm install -g @openai/codex@latest".to_string()),
            }],
            &base_url,
            Duration::from_secs(2),
            5_000,
            upgraded_gen,
            true,
        )
        .await;
        assert!(!fresh_after_upgrade[0].update_available);

        // Now the slow pre-upgrade probe finishes with stale installed v1.0.0 and
        // tries to commit under `pre_probe_gen`. Even with `force = true`, it MUST
        // NOT overwrite the newer upgraded cache entry!
        let _stale_result = check_targets_with_cache_at_generation(
            &cache,
            vec![InstalledCliTarget {
                id: "codex",
                tool_command: "codex".to_string(),
                package: "@openai/codex",
                installed_version: Some("1.0.0".to_string()),
                can_auto_update: true,
                update_command: Some("npm install -g @openai/codex@latest".to_string()),
            }],
            &base_url,
            Duration::from_secs(2),
            5_100,
            pre_probe_gen,
            true,
        )
        .await;

        let cached = cache
            .get_if_fresh(5_200)
            .await
            .expect("newer upgraded cache must remain intact");
        assert_eq!(cached[0].installed_version.as_deref(), Some("2.0.0"));
        assert!(!cached[0].update_available);
    }

    #[tokio::test]
    async fn cache_reuses_result_for_12_hours_and_force_bypasses() {
        let (base_url, hits) =
            spawn_mock_registry(r#"{"version":"2.0.0"}"#, "HTTP/1.1 200 OK", Duration::ZERO).await;
        let cache = UpdateCache::new();
        let make_targets = || {
            vec![InstalledCliTarget {
                id: "codex",
                tool_command: "codex".to_string(),
                package: "@openai/codex",
                installed_version: Some("1.5.0".to_string()),
                can_auto_update: true,
                update_command: Some("npm install -g @openai/codex@latest".to_string()),
            }]
        };

        let t0 = 1_000_000u64;
        let first = check_targets_with_cache(
            &cache,
            make_targets(),
            &base_url,
            Duration::from_secs(2),
            t0,
            false,
        )
        .await;
        assert_eq!(first.len(), 1);
        assert!(first[0].update_available);
        assert_eq!(first[0].latest_version.as_deref(), Some("2.0.0"));
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        let cached = check_targets_with_cache(
            &cache,
            make_targets(),
            &base_url,
            Duration::from_secs(2),
            t0 + UPDATE_CACHE_TTL_MS - 1,
            false,
        )
        .await;
        assert_eq!(cached, first);
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        let forced = check_targets_with_cache(
            &cache,
            make_targets(),
            &base_url,
            Duration::from_secs(2),
            t0 + 100,
            true,
        )
        .await;
        assert_eq!(forced[0].latest_version.as_deref(), Some("2.0.0"));
        assert_eq!(hits.load(Ordering::SeqCst), 2);

        let expired = check_targets_with_cache(
            &cache,
            make_targets(),
            &base_url,
            Duration::from_secs(2),
            t0 + 100 + UPDATE_CACHE_TTL_MS,
            false,
        )
        .await;
        assert_eq!(expired[0].latest_version.as_deref(), Some("2.0.0"));
        assert_eq!(hits.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn offline_and_timeout_degrade_silently_without_false_updates() {
        let (slow_url, _) = spawn_mock_registry(
            r#"{"version":"9.9.9"}"#,
            "HTTP/1.1 200 OK",
            Duration::from_millis(400),
        )
        .await;
        let cache = UpdateCache::new();
        let targets = vec![InstalledCliTarget {
            id: "omp",
            tool_command: "omp".to_string(),
            package: "@oh-my-pi/pi-coding-agent",
            installed_version: Some("1.0.0".to_string()),
            can_auto_update: false,
            update_command: Some("bun install -g @oh-my-pi/pi-coding-agent".to_string()),
        }];

        let timed_out = check_targets_with_cache(
            &cache,
            targets.clone(),
            &slow_url,
            Duration::from_millis(80),
            10_000,
            true,
        )
        .await;
        assert_eq!(timed_out.len(), 1);
        assert!(!timed_out[0].update_available);
        assert!(timed_out[0].latest_version.is_none());
        assert!(timed_out[0].error.is_some());

        let (err_url, _) = spawn_mock_registry(
            r#"{"error":"unavailable"}"#,
            "HTTP/1.1 503 Service Unavailable",
            Duration::ZERO,
        )
        .await;
        let offline = check_targets_with_cache(
            &cache,
            targets,
            &err_url,
            Duration::from_secs(2),
            20_000,
            true,
        )
        .await;
        assert_eq!(offline.len(), 1);
        assert!(!offline[0].update_available);
        assert!(offline[0].latest_version.is_none());
        assert!(offline[0]
            .error
            .as_deref()
            .is_some_and(|e| e.contains("503")));
    }

    #[test]
    fn builtin_update_metadata_matches_policy() {
        let omp = builtin_acp_client_preset("omp").expect("omp");
        assert_eq!(omp.update_package, Some("@oh-my-pi/pi-coding-agent"));
        assert!(!omp.can_auto_update);
        assert_eq!(
            omp.update_command_hint,
            Some("bun install -g @oh-my-pi/pi-coding-agent")
        );

        for read_only in ["antigravity", "cursor", "freehand"] {
            let preset = builtin_acp_client_preset(read_only).expect(read_only);
            assert!(preset.update_package.is_none());
            assert!(!preset.can_auto_update);
        }
    }
}

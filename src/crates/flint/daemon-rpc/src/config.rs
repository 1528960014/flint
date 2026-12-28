//! Local-disk JSON configuration store and JSON-RPC command pack for `flint-daemon`.
//!
//! Matches `src/web-ui/src/infrastructure/api/service-api/ConfigAPI.ts` and
//! `src/web-ui/src/infrastructure/api/adapters/tauri-adapter.ts` (`isExpectedTauriRequestError`).

use crate::{DaemonEventBus, DaemonRouter};
use flint_host_paths::{hidden_data_directory, FlintHostPaths};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::Mutex;

static TMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Unwraps the standard `{ "request": { ... } }` envelope used by `web-ui` APIs,
/// falling back to the top-level params object if no `request` object is present.
pub(crate) fn unwrap_request(params: &Value) -> &Value {
    params
        .get("request")
        .filter(|value| value.is_object())
        .unwrap_or(params)
}

/// Resolves Flint's base user root directory (`PathManager::user_root_dir`):
/// 1. `FLINT_DATA_DIR` or `OPENBITFUN_USER_ROOT` environment variable (if set and non-empty)
/// 2. OS default:
///    - Windows: `%APPDATA%/flint`
///    - macOS:   `~/Library/Application Support/flint`
///    - Linux:   `$XDG_CONFIG_HOME/flint` or `~/.config/flint`
pub fn resolve_flint_data_dir() -> PathBuf {
    for env_key in ["FLINT_DATA_DIR", "OPENBITFUN_USER_ROOT"] {
        if let Some(custom) = std::env::var_os(env_key) {
            if !custom.is_empty() {
                return PathBuf::from(custom);
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            if !appdata.is_empty() {
                return PathBuf::from(appdata).join("flint");
            }
        }
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            if !profile.is_empty() {
                return PathBuf::from(profile)
                    .join("AppData")
                    .join("Roaming")
                    .join("flint");
            }
        }
        std::env::temp_dir().join("flint")
    }

    #[cfg(target_os = "macos")]
    {
        if let Some(home) = std::env::var_os("HOME") {
            if !home.is_empty() {
                return PathBuf::from(home)
                    .join("Library")
                    .join("Application Support")
                    .join("flint");
            }
        }
        std::env::temp_dir().join("flint")
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME") {
            if !xdg.is_empty() {
                return PathBuf::from(xdg).join("flint");
            }
        }
        if let Some(home) = std::env::var_os("HOME") {
            if !home.is_empty() {
                return PathBuf::from(home).join(".config").join("flint");
            }
        }
        std::env::temp_dir().join("flint")
    }
}

/// Resolves Flint's primary `app.json` config path:
/// 1. `FLINT_CONFIG_PATH` environment variable (if set and non-empty)
/// 2. `<FLINT_DATA_DIR>/config/app.json` (or OS default `<data_dir>/config/app.json`)
pub fn resolve_config_path() -> PathBuf {
    if let Some(custom) = std::env::var_os("FLINT_CONFIG_PATH") {
        if !custom.is_empty() {
            return PathBuf::from(custom);
        }
    }
    resolve_flint_data_dir().join("config").join("app.json")
}

/// Resolves Flint's product home directory (`~/.flint`), matching Tauri `PathManager::product_home_dir`.
///
/// Precedence:
/// 1. `FLINT_HOME_DIR` / `OPENBITFUN_HOME` / `OPENBITFUN_E2E_HOME`
/// 2. OS user home directory + `.flint` (`%USERPROFILE%\.flint` / `$HOME/.flint`).
///
/// Note: `FLINT_DATA_DIR` / `OPENBITFUN_USER_ROOT` intentionally do NOT override
/// `product_home_dir` so setting `FLINT_DATA_DIR` never detaches the daemon from
/// the user's real `~/.flint/projects/` and `~/.flint/personal_assistant/` trees.
/// Hermetic tests should use [`FlintStorageRoots::from_test_root`] /
/// [`FlintStorageRoots::from_user_root`] or set `FLINT_HOME_DIR` explicitly.
pub fn resolve_flint_product_home_dir() -> PathBuf {
    for env_key in ["FLINT_HOME_DIR", "OPENBITFUN_HOME", "OPENBITFUN_E2E_HOME"] {
        if let Some(custom) = std::env::var_os(env_key) {
            if !custom.is_empty() {
                return PathBuf::from(custom);
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            if !profile.is_empty() {
                return PathBuf::from(profile).join(hidden_data_directory());
            }
        }
    }
    if let Some(home) = std::env::var_os("HOME") {
        if !home.is_empty() {
            return PathBuf::from(home).join(hidden_data_directory());
        }
    }
    resolve_flint_data_dir().join(hidden_data_directory())
}

const SSH_CONNECTION_ID_PORT_SEPARATOR: char = '#';
const WORKSPACE_HOST_PREFIX: &str = "workspace-host-";

fn direct_port_scope(id: &str) -> Option<&str> {
    let rest = id.strip_prefix("ssh-")?;
    let at = rest.find('@')?;
    let after_at = &rest[at + 1..];
    let separator = after_at.find(SSH_CONNECTION_ID_PORT_SEPARATOR)?;
    let scope_and_suffix = &after_at[separator + 1..];
    let scope = scope_and_suffix
        .split_once('-')
        .map_or(scope_and_suffix, |(scope, _)| scope);
    let (port, disambiguator) = match scope.split_once('~') {
        Some((port, n)) => (port, Some(n)),
        None => (scope, None),
    };
    if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) || port.parse::<u16>().is_err()
    {
        return None;
    }
    if disambiguator.is_some_and(|n| n.is_empty() || !n.bytes().all(|b| b.is_ascii_digit())) {
        return None;
    }
    Some(scope)
}

fn percent_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex_digits = value.get(index + 1..index + 3)?;
            if !hex_digits.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            out.push(u8::from_str_radix(hex_digits, 16).ok()?);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Port scope carried by a port-scoped SSH connection id (`ssh-user@host#2222`),
/// matching `openbitfun_services_core::workspace_identity::ssh_connection_id_port_scope`.
pub fn ssh_connection_id_port_scope(connection_id: &str) -> Option<String> {
    let id = connection_id.trim();
    if let Some(wrapped) = id.strip_prefix(WORKSPACE_HOST_PREFIX) {
        return direct_port_scope(&percent_decode(wrapped)?).map(str::to_string);
    }
    direct_port_scope(id).map(str::to_string)
}

/// SSH host string used for workspace identity (stable id, runtime key, and session path),
/// matching `openbitfun_services_core::workspace_identity::ssh_workspace_identity_host`.
pub fn ssh_workspace_identity_host(
    host: &str,
    connection_id: Option<&str>,
    _root: &str,
) -> String {
    let Some(connection_id) = connection_id else {
        return host.to_string();
    };
    match ssh_connection_id_port_scope(connection_id) {
        Some(scope) => format!(
            "{}{SSH_CONNECTION_ID_PORT_SEPARATOR}{scope}",
            host.trim()
        ),
        None => host.to_string(),
    }
}

/// Normalizes a remote POSIX workspace root path, matching
/// `openbitfun_services_core::workspace_identity::normalize_remote_workspace_path`.
pub fn normalize_remote_workspace_path(path: &str) -> String {
    let mut s = path.trim().replace('\\', "/");
    while s.contains("//") {
        s = s.replace("//", "/");
    }
    if s == "/" {
        return s;
    }
    s.trim_end_matches('/').to_string()
}

/// Pre-24-hex local project runtime slug, matching
/// `openbitfun_services_core::workspace_identity::build_project_runtime_slug`.
pub fn build_project_runtime_slug(canonical: &str) -> String {
    let slug: String = canonical
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() {
                ch.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();

    let slug = slug.trim_matches('-');
    let slug = if slug.is_empty() { "workspace" } else { slug };

    if slug.len() <= 120 {
        return slug.to_string();
    }

    let hash = hex::encode(Sha256::digest(canonical.as_bytes()));
    let suffix = &hash[..12];
    let max_prefix_len = 120_usize.saturating_sub(suffix.len() + 1);
    let prefix = slug[..max_prefix_len].trim_end_matches('-');
    format!("{prefix}-{suffix}")
}

#[cfg(windows)]
fn sanitize_windows_path_component(component: &str) -> String {
    let mut sanitized: String = component
        .chars()
        .map(|c| match c {
            '<' | '>' | '"' | ':' | '/' | '\\' | '|' | '?' | '*' => '-',
            c if c.is_control() => '-',
            _ => c,
        })
        .collect();
    while sanitized.ends_with('.') || sanitized.ends_with(' ') {
        sanitized.pop();
    }
    if sanitized.is_empty() {
        return "_".to_string();
    }
    let stem = sanitized
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    let reserved = matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    );
    if reserved {
        sanitized.insert(0, '_');
    }
    sanitized
}

/// Sanitizes a single path component for the legacy `remote_ssh` mirror tree,
/// matching `openbitfun_services_core::workspace_identity::sanitize_remote_mirror_path_component`.
pub fn sanitize_remote_mirror_path_component(component: &str) -> String {
    let t = component.trim();
    if t.is_empty() {
        return "_".to_string();
    }
    if t == "." {
        return "_dot_".to_string();
    }
    if t == ".." {
        return "_dotdot_".to_string();
    }
    #[cfg(windows)]
    {
        sanitize_windows_path_component(t)
    }
    #[cfg(not(windows))]
    {
        t.chars()
            .map(|c| if c == '/' || c == '\0' { '-' } else { c })
            .collect()
    }
}

/// SSH host or alias as a single directory name under `remote_ssh/`, matching
/// `openbitfun_services_core::workspace_identity::sanitize_ssh_hostname_for_mirror`.
pub fn sanitize_ssh_hostname_for_mirror(host: &str) -> String {
    sanitize_remote_mirror_path_component(&host.trim().to_lowercase())
}

/// Maps a normalized remote workspace root to relative path segments under the host mirror dir,
/// matching `openbitfun_services_core::workspace_identity::remote_root_to_mirror_subpath`.
pub fn remote_root_to_mirror_subpath(remote_root_norm: &str) -> PathBuf {
    let mut pb = PathBuf::new();
    if remote_root_norm == "/" {
        pb.push("_root");
        return pb;
    }
    for seg in remote_root_norm.trim_start_matches('/').split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            pb.pop();
            continue;
        }
        pb.push(sanitize_remote_mirror_path_component(seg));
    }
    if pb.as_os_str().is_empty() {
        pb.push("_root");
    }
    pb
}

/// Legacy pre-24-hex local sessions directory: `<projects_root>/<slug>/sessions`.
pub fn legacy_local_workspace_sessions_dir(projects_root: &Path, workspace_path: &Path) -> PathBuf {
    let canonical = canonical_workspace_root_norm(workspace_path);
    projects_root
        .join(build_project_runtime_slug(&canonical))
        .join("sessions")
}

/// Legacy pre-24-hex remote sessions mirror directory:
/// `<product_home_dir>/remote_ssh/<sanitized_host>/<remote_path_segments>/sessions`.
pub fn legacy_remote_workspace_sessions_dir(
    product_home_dir: &Path,
    ssh_host: &str,
    remote_root: &str,
) -> PathBuf {
    let norm = normalize_remote_workspace_path(remote_root);
    product_home_dir
        .join("remote_ssh")
        .join(sanitize_ssh_hostname_for_mirror(ssh_host))
        .join(remote_root_to_mirror_subpath(&norm))
        .join("sessions")
}

/// Canonical normalized path matching `PathManager::project_runtime_key` (`dunce::canonicalize`
/// + forward slashes).
pub fn canonical_workspace_root_norm(path: &Path) -> String {
    let canonical = dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    canonical.to_string_lossy().replace('\\', "/")
}

/// 24-hex local project runtime key matching `openbitfun_services_core::workspace_identity::local_workspace_runtime_key`.
pub fn local_workspace_runtime_key(canonical_root_norm: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"runtime-local\0");
    hasher.update(canonical_root_norm.as_bytes());
    hex::encode(&hasher.finalize()[..12])
}

/// Computes the 24-hex local project runtime key directly from a workspace filesystem path.
pub fn local_workspace_runtime_key_for_path(path: &Path) -> String {
    local_workspace_runtime_key(&canonical_workspace_root_norm(path))
}

/// 24-hex remote workspace runtime key matching `openbitfun_services_core::workspace_identity::remote_workspace_runtime_key`.
pub fn remote_workspace_runtime_key(ssh_host: &str, remote_root_norm: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"runtime-remote\0");
    hasher.update(ssh_host.trim().to_ascii_lowercase().as_bytes());
    hasher.update(b"\0");
    hasher.update(remote_root_norm.as_bytes());
    hex::encode(&hasher.finalize()[..12])
}

/// Stable local workspace ID (`local_<32-hex>`) matching `openbitfun_services_core::workspace_identity::local_workspace_stable_storage_id`.
pub fn local_workspace_stable_storage_id(canonical_root_norm: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"localhost\n");
    hasher.update(canonical_root_norm.as_bytes());
    format!("local_{}", hex::encode(&hasher.finalize()[..16]))
}

/// Authoritative storage roots shared with Tauri Flint (`openbitfun-core::PathManager`).
#[derive(Debug, Clone)]
pub struct FlintStorageRoots {
    /// User config/root dir (Windows: `%APPDATA%\flint`, macOS: `~/Library/Application Support/flint`).
    pub user_root: PathBuf,
    /// User data dir (`<user_root>/data`).
    pub user_data_dir: PathBuf,
    /// Product home dir (`%USERPROFILE%\.flint` / `~/.flint`).
    pub product_home_dir: PathBuf,
}

impl FlintStorageRoots {
    pub fn from_env() -> Self {
        let user_root = resolve_flint_data_dir();
        let user_data_dir = user_root.join("data");
        let product_home_dir = resolve_flint_product_home_dir();
        Self {
            user_root,
            user_data_dir,
            product_home_dir,
        }
    }

    pub fn from_user_root(user_root: PathBuf) -> Self {
        let user_data_dir = user_root.join("data");
        let product_home_dir = user_root.join("flint-home");
        Self {
            user_root,
            user_data_dir,
            product_home_dir,
        }
    }

    /// Creates isolated storage roots anchored under `test_root` so hermetic tests
    /// never read or mutate the host user's real `~/.flint` directory.
    pub fn from_test_root(test_root: PathBuf) -> Self {
        Self::from_user_root(test_root)
    }

    pub fn new(user_root: PathBuf, user_data_dir: PathBuf, product_home_dir: PathBuf) -> Self {
        Self {
            user_root,
            user_data_dir,
            product_home_dir,
        }
    }

    pub fn workspace_data_file(&self) -> PathBuf {
        self.user_data_dir.join("workspace_data.json")
    }

    pub fn personal_assistant_dir(&self) -> PathBuf {
        self.product_home_dir.join("personal_assistant")
    }

    pub fn projects_root_dir(&self) -> PathBuf {
        self.product_home_dir.join("projects")
    }

    pub fn remote_ssh_mirror_root_dir(&self) -> PathBuf {
        self.product_home_dir.join("remote_ssh")
    }

    pub fn local_workspace_sessions_dir(&self, workspace_path: &Path) -> PathBuf {
        self.projects_root_dir()
            .join(local_workspace_runtime_key_for_path(workspace_path))
            .join("sessions")
    }

    pub fn legacy_local_workspace_sessions_dir(&self, workspace_path: &Path) -> PathBuf {
        legacy_local_workspace_sessions_dir(&self.projects_root_dir(), workspace_path)
    }

    pub fn remote_workspace_sessions_dir(&self, ssh_host: &str, remote_root: &str) -> PathBuf {
        let norm = normalize_remote_workspace_path(remote_root);
        self.projects_root_dir()
            .join(remote_workspace_runtime_key(ssh_host, &norm))
            .join("sessions")
    }

    pub fn legacy_remote_workspace_sessions_dir(
        &self,
        ssh_host: &str,
        remote_root: &str,
    ) -> PathBuf {
        legacy_remote_workspace_sessions_dir(&self.product_home_dir, ssh_host, remote_root)
    }

    pub fn memory_home_dir(&self) -> PathBuf {
        self.product_home_dir.join("memory")
    }

    pub(crate) fn global_memory_roots(&self) -> flint_memory2::MemoryRoots {
        flint_memory2::MemoryRoots::new(self.memory_home_dir())
            .with_credential_dir(self.memory_credentials_dir())
    }

    pub fn memory_credentials_dir(&self) -> PathBuf {
        self.user_data_dir.join("memory")
    }

    pub fn items_db_file(&self) -> PathBuf {
        self.user_data_dir.join("flint_items.db")
    }

    pub fn super_agent_db_file(&self) -> PathBuf {
        self.user_data_dir.join("flint_super_agent.db")
    }

    pub fn cron_jobs_file(&self) -> PathBuf {
        self.user_data_dir.join("cron").join("jobs.json")
    }

    pub fn automations_file(&self) -> PathBuf {
        self.user_data_dir.join("automations.json")
    }

    pub fn bg_jobs_dir(&self) -> PathBuf {
        self.user_data_dir.join("bg_jobs")
    }

    pub fn sparks_dir(&self) -> PathBuf {
        self.user_data_dir.join("sparks")
    }

    pub fn token_usage_dir(&self) -> PathBuf {
        self.user_data_dir.join("token_usage")
    }

    pub fn antigravity_accounts_dir(&self) -> PathBuf {
        self.user_data_dir.join("antigravity_accounts")
    }

    pub fn acp_model_catalog_cache_file(&self) -> PathBuf {
        self.user_data_dir.join("acp_model_catalog_cache.json")
    }
}

impl FlintHostPaths for FlintStorageRoots {
    fn product_home_dir(&self) -> PathBuf {
        self.product_home_dir.clone()
    }

    fn user_data_dir(&self) -> PathBuf {
        self.user_data_dir.clone()
    }

    fn is_local_assistant_workspace_path(&self, path: &str) -> bool {
        let p = Path::new(path);
        p.is_absolute() && p.starts_with(self.personal_assistant_dir())
    }

    fn resolve_assistant_workspace_dir(
        &self,
        assistant_id: Option<&str>,
        fallback: Option<&str>,
    ) -> PathBuf {
        let base = fallback
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|f| PathBuf::from(f).join("personal_assistant"))
            .unwrap_or_else(|| self.personal_assistant_dir());
        match assistant_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => base.join(format!("workspace-{id}")),
            None => base.join("workspace"),
        }
    }
}

/// Atomically writes a JSON value to `path` via a unique sibling temp file + rename.
pub(crate) fn atomic_write_json(path: &Path, value: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|err| format!("Failed to serialize JSON for '{}': {err}", path.display()))?;
    atomic_write_json_bytes(path, &bytes)
}

pub(crate) fn atomic_write_json_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    prepare_json_bytes(path, bytes)?.commit()
}

/// Stage and sync first; history maintenance can recheck ownership around
/// just the atomic rename, without holding a producer lock across disk I/O.
pub(crate) struct PreparedJson {
    path: PathBuf,
    tmp: PathBuf,
}

impl PreparedJson {
    pub(crate) fn commit(mut self) -> Result<(), String> {
        fs::rename(&self.tmp, &self.path).map_err(|e| {
            format!(
                "Failed to atomically replace '{}': {e}",
                self.path.display()
            )
        })?;
        self.tmp.clear();
        Ok(())
    }
}

impl Drop for PreparedJson {
    fn drop(&mut self) {
        if !self.tmp.as_os_str().is_empty() {
            let _ = fs::remove_file(&self.tmp);
        }
    }
}

pub(crate) fn prepare_json_bytes(path: &Path, bytes: &[u8]) -> Result<PreparedJson, String> {
    let parent = path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)
        .map_err(|err| format!("Failed to create directory '{}': {err}", parent.display()))?;

    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("data.json");
    let seq = TMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(".{file_name}.tmp.{}.{seq}", std::process::id());
    let tmp_path = parent.join(tmp_name);

    let write_res = (|| -> std::io::Result<()> {
        let mut file = File::create(&tmp_path)?;
        file.write_all(bytes)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to write temporary file '{}': {err}",
            tmp_path.display()
        ));
    }

    Ok(PreparedJson {
        path: path.to_path_buf(),
        tmp: tmp_path,
    })
}

fn parse_dot_path(path: &str) -> Result<Vec<&str>, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Config path must not be empty".to_string());
    }
    let segments: Vec<&str> = trimmed.split('.').collect();
    if segments.iter().any(|segment| segment.is_empty()) {
        return Err(format!("Invalid config path: '{path}'"));
    }
    Ok(segments)
}

pub(crate) fn get_by_dot_path<'a>(root: &'a Value, path: &str) -> Option<&'a Value> {
    let segments = parse_dot_path(path).ok()?;
    let mut cursor = root;
    for segment in segments {
        cursor = cursor.as_object()?.get(segment)?;
    }
    Some(cursor)
}

pub(crate) fn set_by_dot_path(root: &mut Value, path: &str, value: Value) -> Result<(), String> {
    let segments = parse_dot_path(path)?;
    if !root.is_object() {
        *root = Value::Object(Map::new());
    }

    let mut cursor = root;
    for segment in &segments[..segments.len() - 1] {
        let map = cursor
            .as_object_mut()
            .ok_or_else(|| format!("Config root is not an object while setting '{path}'"))?;
        let entry = map
            .entry((*segment).to_string())
            .or_insert_with(|| Value::Object(Map::new()));
        if !entry.is_object() {
            return Err(format!("Config parent is not an object while setting '{path}'"));
        }
        cursor = entry;
    }

    let leaf = segments[segments.len() - 1];
    let map = cursor
        .as_object_mut()
        .ok_or_else(|| format!("Config parent is not an object while setting '{path}'"))?;
    map.insert(leaf.to_string(), value);
    Ok(())
}

pub(crate) fn remove_by_dot_path(root: &mut Value, path: &str) -> Result<bool, String> {
    let segments = parse_dot_path(path)?;
    let mut cursor = root;
    for segment in &segments[..segments.len() - 1] {
        let parent = cursor.as_object_mut().ok_or_else(|| format!("Invalid parent for '{path}'"))?;
        let Some(next) = parent.get_mut(*segment) else {
            return Ok(false);
        };
        cursor = next;
    }
    let leaf = segments[segments.len() - 1];
    Ok(cursor
        .as_object_mut()
        .ok_or_else(|| format!("Invalid parent for '{path}'"))?
        .remove(leaf)
        .is_some())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ConfigLoadState {
    Missing,
    Loaded,
    Unreadable(String),
}

pub(crate) struct ConfigRuntimeState {
    pub(crate) data: Value,
    pub(crate) load_state: ConfigLoadState,
    pub(crate) revision: u64,
}

fn load_config_file(path: &Path) -> (Value, ConfigLoadState) {
    match fs::read_to_string(path) {
        Ok(content) => match serde_json::from_str::<Value>(content.strip_prefix('\u{feff}').unwrap_or(&content)) {
            Ok(Value::Object(map)) => (Value::Object(map), ConfigLoadState::Loaded),
            Ok(_) => {
                let reason = format!(
                    "Config file '{}' does not contain a JSON object",
                    path.display()
                );
                eprintln!("[flint-daemon] {reason}; refusing blind overwrites until repaired");
                (Value::Object(Map::new()), ConfigLoadState::Unreadable(reason))
            }
            Err(err) => {
                let reason = format!("Failed to parse config file '{}': {err}", path.display());
                eprintln!("[flint-daemon] {reason}; refusing blind overwrites until repaired");
                (Value::Object(Map::new()), ConfigLoadState::Unreadable(reason))
            }
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            (Value::Object(Map::new()), ConfigLoadState::Missing)
        }
        Err(err) => {
            let reason = format!("Failed to read config file '{}': {err}", path.display());
            eprintln!("[flint-daemon] {reason}; refusing blind overwrites until readable");
            (Value::Object(Map::new()), ConfigLoadState::Unreadable(reason))
        }
    }
}

/// Preserve the actual file, not the cache (which is empty for malformed JSON).
/// Restoring the backup over the config file recovers even unknown fields and
/// non-UTF-8 bytes. Never replace an earlier backup, including on a retry.
fn backup_before_change(path: &Path, label: &str) -> Result<PathBuf, String> {
    let original = match fs::read(path) {
        Ok(bytes) => bytes,
        // A reset still needs a verified receipt for the empty pre-install state.
        Err(e) if label == "pre-reset" && e.kind() == std::io::ErrorKind::NotFound => b"{}".to_vec(),
        Err(err) => return Err(format!("Operation aborted: cannot read '{}' for rollback backup: {err}", path.display())),
    };
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let dir = parent.join("backups");
    fs::create_dir_all(&dir).map_err(|err| {
        format!("Operation aborted: cannot create backup directory '{}': {err}", dir.display())
    })?;
    let backup = dir.join(format!(
        "app_{label}_{}_{}.json",
        chrono::Utc::now().format("%Y%m%d_%H%M%S"),
        uuid::Uuid::new_v4().simple()
    ));
    let mut options = File::options();
    options.write(true).create_new(true);
    // Configuration can contain credentials. A rollback copy isn't public data.
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&backup).map_err(|err| {
        format!("Operation aborted: cannot create rollback backup '{}': {err}", backup.display())
    })?;
    let result = (|| -> std::io::Result<()> {
        file.write_all(&original)?;
        file.sync_all()?;
        drop(file);
        if fs::read(&backup)? != original {
            return Err(std::io::Error::other("backup differs from the original file"));
        }
        #[cfg(unix)]
        {
            // Persist the directory entries as well, including a newly created backups/.
            File::open(&dir)?.sync_all()?;
            File::open(parent)?.sync_all()?;
        }
        Ok(())
    })();
    if let Err(err) = result {
        let _ = fs::remove_file(&backup);
        return Err(format!(
            "Operation aborted: cannot write and verify rollback backup '{}': {err}",
            backup.display()
        ));
    }
    Ok(backup)
}

fn backup_before_full_reset(path: &Path) -> Result<PathBuf, String> {
    backup_before_change(path, "pre-reset")
        .map_err(|err| err.replacen("Operation aborted:", "Reset aborted:", 1))
}

fn is_custom_headers(key: &str) -> bool {
    key.bytes().filter(|b| *b != b'_').map(|b| b.to_ascii_lowercase()).eq(b"customheaders".iter().copied())
}

pub(crate) fn is_sensitive_config_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "keyboard" | "hotkey" | "hotkeys" | "keyword" | "keywords" | "keybinding" | "keybindings"
    ) {
        return false;
    }
    is_custom_headers(key)
        || lower.contains("secret")
        || lower.contains("token")
        || lower.contains("password")
        || lower.contains("passphrase")
        || lower.contains("credential")
        || lower.contains("authorization")
        || lower.contains("bearer")
        || lower.contains("cookie")
        || lower.contains("api_key")
        || lower.contains("apikey")
        || lower.contains("webhook")
        || (lower.contains("key")
            && !lower.contains("keyboard")
            && !lower.contains("hotkey")
            && !lower.contains("keyword")
            && !lower.contains("keybinding"))
}

pub(crate) fn redact_sensitive_config(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                if is_sensitive_config_key(k) {
                    out.insert(k.clone(), Value::String("[REDACTED]".to_string()));
                } else {
                    out.insert(k.clone(), redact_sensitive_config(v));
                }
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(redact_sensitive_config).collect()),
        other => other.clone(),
    }
}

pub(crate) fn redact_config_value_for_path(path: &str, value: &Value) -> Value {
    if path
        .split('.')
        .any(|segment| !segment.is_empty() && is_sensitive_config_key(segment))
    {
        return Value::String("[REDACTED]".to_string());
    }
    redact_sensitive_config(value)
}

fn find_existing_object_field<'a>(obj: &'a Map<String, Value>, key: &str) -> Option<&'a Value> {
    obj.get(key).or_else(|| {
        if is_custom_headers(key) {
            obj.iter()
                .find(|(ek, _)| is_custom_headers(ek))
                .map(|(_, ev)| ev)
        } else if key.eq_ignore_ascii_case("api_key") || key.eq_ignore_ascii_case("apikey") {
            obj.iter()
                .find(|(ek, _)| {
                    ek.eq_ignore_ascii_case("api_key") || ek.eq_ignore_ascii_case("apikey")
                })
                .map(|(_, ev)| ev)
        } else {
            None
        }
    })
}

pub(crate) fn get_existing_for_redaction<'a>(data: &'a Value, dot_path: &str) -> Option<&'a Value> {
    let mut cur = data;
    for segment in dot_path.split('.') {
        if segment.is_empty() {
            return None;
        }
        cur = find_existing_object_field(cur.as_object()?, segment)?;
    }
    Some(cur)
}

fn find_existing_array_item<'a>(
    existing_arr: Option<&'a Vec<Value>>,
    incoming_item: &Value,
    idx: usize,
) -> Option<&'a Value> {
    let arr = existing_arr?;
    if let Some(id) = incoming_item
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(matched) = arr.iter().find(|old| {
            old.get("id").and_then(Value::as_str).map(str::trim) == Some(id)
        }) {
            return Some(matched);
        }
    }
    arr.get(idx)
}

pub(crate) fn find_redacted_overwrite(existing: Option<&Value>, incoming: &Value, path: &str) -> Option<String> {
    match incoming {
        Value::String(s) if s == "[REDACTED]" => {
            // A redacted header container placeholder is never a valid header map on import,
            // regardless of alias spelling (custom_headers vs customHeaders) or array position.
            if path
                .rsplit('.')
                .next()
                .map(|seg| seg.split('[').next().unwrap_or(seg))
                .is_some_and(is_custom_headers)
            {
                return Some(path.to_string());
            }
            if let Some(Value::String(old)) = existing {
                if !old.is_empty() && old != "[REDACTED]" {
                    return Some(path.to_string());
                }
            }
            None
        }
        Value::Object(map) => {
            let existing_obj = existing.and_then(Value::as_object);
            for (k, v) in map {
                let child_path = if path.is_empty() {
                    k.clone()
                } else {
                    format!("{path}.{k}")
                };
                let existing_child = existing_obj.and_then(|o| find_existing_object_field(o, k));
                if let Some(hit) = find_redacted_overwrite(existing_child, v, &child_path) {
                    return Some(hit);
                }
            }
            None
        }
        Value::Array(items) => {
            let existing_arr = existing.and_then(Value::as_array);
            for (idx, item) in items.iter().enumerate() {
                let child_path = format!("{path}[{idx}]");
                let existing_item = find_existing_array_item(existing_arr, item, idx);
                if let Some(hit) = find_redacted_overwrite(existing_item, item, &child_path) {
                    return Some(hit);
                }
            }
            None
        }
        _ => None,
    }
}

use openbitfun_core::service::config::{self as schema, GlobalConfig};

// Only advertise mutable schema roots. Optional/unknown keys retain the exact
// missing-path contract (notably appearance.selection on a new store).
pub(crate) fn schema_defaults() -> &'static Value {
    static DEFAULTS: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    DEFAULTS.get_or_init(|| {
        let config = GlobalConfig::default();
        let mut value = serde_json::json!(config);
        // Omitted by serde when default, but still a readable selector.
        value["ai"]["task_models"] = serde_json::json!(config.ai.task_models);
        value
    })
}

fn config_value<'a>(data: &'a Value, path: &str) -> Result<&'a Value, String> {
    if let Some(value) = get_by_dot_path(data, path) {
        return Ok(value);
    }
    // A stored camelCase market (including an explicit empty list) takes
    // precedence over the built-in defaults, just like the canonical key.
    if path == "app.skill_market" {
        if let Some(value) = get_by_dot_path(data, "app.skillMarket") {
            return Ok(value);
        }
    }
    if matches!(path, "ai.models" | "ai.default_models" | "ai.task_models"
        | "ai.agent_model_defaults" | "ai.model_routing" | "ai.btw" | "app.flow_chat"
        | "app.project_defaults" | "app.assistant_default_sessions" | "app.skill_market"
        | "editor" | "memories" | "media") {
        if let Some((parent, _)) = path.split_once('.') {
            if data.get(parent).is_some_and(|v| !v.is_object()) {
                return Err(format!("Invalid configuration object: '{parent}'"));
            }
        }
        if let Some(value) = get_by_dot_path(schema_defaults(), path) {
            return Ok(value);
        }
    }
    Err(format!("Config path not found: '{path}'"))
}

// Bootstrap a document the typed core can actually reload. Never replace
// arrays, credentials, explicit nulls or extension fields with typed projections.
pub(crate) fn fill_missing(value: &mut Value, defaults: &Value) {
    if let (Some(map), Some(fields)) = (value.as_object_mut(), defaults.as_object()) {
        for (key, default) in fields {
            // Treat a market as one choice: do not inject default sources into
            // a legacy provider record (or shadow a camelCase private market).
            if key == "skill_market" && (map.contains_key(key) || map.contains_key("skillMarket")) {
                continue;
            }
            match map.get_mut(key) {
                Some(child) => fill_missing(child, default),
                None => { map.insert(key.clone(), default.clone()); }
            }
        }
    }
}

// The daemon also accepts legacy provider, OAuth and reasoning records. Only
// decode fields used by selector, route and account-pool validation; never
// serialize this view back over the user's model records.
fn model_view(models: &Value) -> Result<Vec<schema::AIModelConfig>, String> {
    models.as_array().ok_or("Expected ai.models array")?.iter().map(|raw| {
        let fields = raw.as_object().ok_or("Expected model object")?;
        let mut view = Map::new();
        for key in ["id", "category", "capabilities", "channel_routing", "enabled"] {
            if let Some(value) = fields.get(key) {
                view.insert(key.into(), value.clone());
            }
        }
        if raw.pointer("/auth/type").and_then(Value::as_str) == Some("subscription_pool") {
            view.insert("auth".into(), raw["auth"].clone());
        }
        // Same legacy enabled default as DaemonModelCatalog::parse_models.
        view.entry("enabled").or_insert(Value::Bool(true));
        let mut model: schema::AIModelConfig = serde_json::from_value(Value::Object(view))
            .map_err(|e| format!("Invalid model selector fields: {e}"))?;
        model.enabled &= !model.id.trim().is_empty();
        Ok(model)
    }).collect()
}

pub(crate) fn validate_model_write(previous: &Value, next: &mut Value, reject_stale: bool) -> Result<Vec<schema::AIModelConfig>, String> {
    let ai = next.get_mut("ai").ok_or("Missing ai section")?;
    let fields = ai.as_object_mut().ok_or("Expected ai object")?;
    let models = fields.entry("models").or_insert_with(|| Value::Array(vec![]));
    let mut projected = model_view(models)?;
    let old = model_view(config_value(previous, "ai.models")?)?;
    schema::channel_routing::validate_channel_routes(&projected)?;
    schema::account_pool::reconcile_account_pool_revisions(&old, &mut projected, reject_stale)?;
    for (raw, model) in models.as_array_mut().ok_or("Expected ai.models array")?.iter_mut().zip(&projected) {
        if let schema::AuthConfig::SubscriptionPool { revision, .. } = &model.auth {
            raw["auth"]["revision"] = serde_json::json!(revision);
        }
    }
    Ok(projected)
}

pub(crate) fn reconcile_selectors(next: &mut Value, models: Vec<schema::AIModelConfig>) -> Result<(), String> {
    let mut config = GlobalConfig::default();
    let ai = next.get_mut("ai").ok_or("Missing ai section")?;
    let fields = ai.as_object().ok_or("Expected ai object")?;
    let mut selectors = serde_json::json!({"models": []});
    for key in ["default_models", "task_models", "agent_model_defaults", "agent_model_selections"] {
        if let Some(value) = fields.get(key) {
            selectors[key] = value.clone();
        }
    }
    let mut projection: schema::AIConfig = serde_json::from_value(selectors)
        .map_err(|e| format!("Invalid ai selectors: {e}"))?;
    projection.models = models;
    config.ai = projection;
    let changes = schema::reconcile_model_references(&mut config);
    if changes.default_models_changed {
        ai["default_models"] = serde_json::json!(config.ai.default_models);
    }
    if changes.task_models_changed {
        ai["task_models"] = serde_json::json!(config.ai.task_models);
    }
    if changes.agent_model_defaults_changed {
        ai["agent_model_defaults"] = serde_json::json!(config.ai.agent_model_defaults);
    }
    Ok(())
}

/// Thread-safe, atomically persisted JSON configuration store.
pub struct ConfigStore {
    pub(crate) path: PathBuf,
    pub(crate) state: Mutex<ConfigRuntimeState>,
    pub(crate) io_lock: Mutex<()>,
}

fn read_config_value(data: &Value, dot_path: &str) -> Result<Value, String> {
    let value = config_value(data, dot_path)?;
    if dot_path == "app.skill_market"
        && openbitfun_config_contracts::SkillMarketConfig::needs_legacy_default_migration(value)
    {
        if let Ok(migrated) =
            serde_json::from_value::<openbitfun_config_contracts::SkillMarketConfig>(value.clone())
        {
            if let Ok(json) = serde_json::to_value(migrated) {
                return Ok(json);
            }
        }
    }
    Ok(value.clone())
}

impl ConfigStore {
    /// Creates a store backed by an explicit config file path (ideal for hermetic tests).
    pub fn new(path: PathBuf) -> Self {
        let (data, load_state) = load_config_file(&path);
        Self {
            path,
            state: Mutex::new(ConfigRuntimeState {
                data,
                load_state,
                revision: 1,
            }),
            io_lock: Mutex::new(()),
        }
    }

    /// Creates a store resolved from `FLINT_CONFIG_PATH` / `FLINT_DATA_DIR` / OS defaults.
    pub fn from_env() -> Self {
        Self::new(resolve_config_path())
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Ensures the store is not stuck in an `Unreadable` state before allowing
    /// normal field writes. If the file was transiently unreadable at startup
    /// and has since become readable, recovers its full contents from disk first.
    pub(crate) async fn ensure_writable_locked(&self) -> Result<(), String> {
        let needs_recheck = {
            let guard = self.state.lock().await;
            !matches!(guard.load_state, ConfigLoadState::Loaded)
        };
        if !needs_recheck {
            return Ok(());
        }
        let disk_path = self.path.clone();
        let (reloaded, reloaded_state) =
            tokio::task::spawn_blocking(move || load_config_file(&disk_path))
                .await
                .map_err(|err| format!("Config re-read task failed: {err}"))?;
        match reloaded_state {
            ConfigLoadState::Loaded | ConfigLoadState::Missing => {
                let mut guard = self.state.lock().await;
                guard.data = reloaded;
                guard.load_state = reloaded_state;
                Ok(())
            }
            ConfigLoadState::Unreadable(reason) => Err(format!(
                "Refusing to overwrite unreadable config file '{}': {reason}",
                self.path.display()
            )),
        }
    }

    pub async fn get_all(&self) -> Value {
        self.state.lock().await.data.clone()
    }

    pub async fn get_path(&self, path: Option<&str>) -> Result<Value, String> {
        let guard = self.state.lock().await;
        match path.map(str::trim).filter(|p| !p.is_empty()) {
            None => Ok(guard.data.clone()),
            Some(_) if matches!(guard.load_state, ConfigLoadState::Unreadable(_)) => Err("Unreadable configuration".into()),
            Some(dot_path) => read_config_value(&guard.data, dot_path),
        }
    }

    pub async fn get_paths(&self, paths: &[String]) -> Result<Map<String, Value>, String> {
        let guard = self.state.lock().await;
        if matches!(guard.load_state, ConfigLoadState::Unreadable(_)) {
            return Err("Unreadable configuration".into());
        }
        let mut out = Map::new();
        for path in paths {
            let trimmed = path.trim();
            if out.contains_key(trimmed) {
                continue;
            }
            let value = read_config_value(&guard.data, trimmed)?;
            out.insert(trimmed.to_string(), value);
        }
        Ok(out)
    }

    pub(crate) async fn sync_global_config_manager(&self) {
        if !openbitfun_core::service::config::GlobalConfigManager::is_initialized() {
            return;
        }
        let matches_global_path = openbitfun_core::infrastructure::PathManager::new()
            .ok()
            .is_some_and(|pm| pm.app_config_file() == self.path);
        if !matches_global_path {
            return;
        }
        if let Err(err) = openbitfun_core::service::config::reload_global_config().await {
            log::warn!(
                "Failed to synchronize GlobalConfigManager after ConfigStore update (path='{}'): {}",
                self.path.display(),
                err
            );
        }
    }

    pub async fn set_path(
        &self,
        path: &str,
        value: Value,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        self.set_checked(path, value, None, events).await
    }

    pub(crate) async fn set_checked(
        &self, path: &str, value: Value, expected: Option<&Value>, events: &DaemonEventBus,
    ) -> Result<(), String> {
        let trimmed = path.trim();
        let _io_guard = self.io_lock.lock().await;
        self.ensure_writable_locked().await?;
        let (next, new_revision) = {
            let guard = self.state.lock().await;
            if let Some(snapshot) = expected {
                if !(trimmed == "ai.models" || (trimmed == "ai" && value.get("models").is_some())) || !snapshot.is_array() {
                    return Err("expectedModels requires an ai.models array".into());
                }
                if config_value(&guard.data, "ai.models")? != snapshot {
                    return Err("SUBSCRIPTION_ACCOUNT_POOL_CONFLICT: model list changed".into());
                }
            }
            let existing = get_existing_for_redaction(&guard.data, trimmed);
            if let Some(hit) = find_redacted_overwrite(existing, &value, trimmed) {
                return Err(format!(
                    "Refusing to overwrite live value at '{hit}' with '[REDACTED]' placeholder"
                ));
            }
            let mut candidate = guard.data.clone();
            if candidate.get("product_id").is_none() {
                fill_missing(&mut candidate, schema_defaults());
            }
            set_by_dot_path(&mut candidate, trimmed, value.clone())?;
            if trimmed == "ai.models" || (trimmed == "ai" && value.get("models").is_some()) {
                let models = validate_model_write(&guard.data, &mut candidate, true)?;
                // Explicit selectors are authoritative, not a validation bypass.
                if trimmed == "ai.models" || value.get("default_models").is_none() {
                    reconcile_selectors(&mut candidate, models)?;
                }
            }
            if trimmed == "ai" || trimmed == "ai.compaction" || trimmed.starts_with("ai.compaction.") {
                if let Some(policy) = candidate.pointer("/ai/compaction").filter(|p| !p.is_null()) {
                    serde_json::from_value::<flint_kernel::CompactionConfig>(policy.clone())
                        .map_err(|err| format!("Invalid ai.compaction configuration: {err}"))?;
                }
            }
            (candidate, guard.revision + 1)
        };
        let event_value = get_by_dot_path(&next, trimmed)
            .map(|v| redact_config_value_for_path(trimmed, v));
        let disk_path = self.path.clone();
        let disk_value = next.clone();
        tokio::task::spawn_blocking(move || atomic_write_json(&disk_path, &disk_value))
            .await
            .map_err(|err| format!("Config write task failed: {err}"))??;
        {
            let mut guard = self.state.lock().await;
            guard.data = next;
            guard.load_state = ConfigLoadState::Loaded;
            guard.revision = new_revision;
        }
        drop(_io_guard);
        self.sync_global_config_manager().await;

        events.emit(
            "config://changed",
            serde_json::json!({
                "path": trimmed,
                "value": event_value,
                "revision": new_revision,
            }),
        );
        Ok(())
    }

    /// Atomically validate, back up, merge, and commit top-level config entries.
    /// Rejects `[REDACTED]` placeholders that would overwrite live secrets and
    /// never leaves a partially written config file on validation or I/O error.
    pub async fn import_atomic(
        &self,
        updates: &Map<String, Value>,
        events: &DaemonEventBus,
    ) -> Result<(Vec<String>, Option<PathBuf>), String> {
        let _io_guard = self.io_lock.lock().await;
        self.ensure_writable_locked().await?;
        let (next, imported_keys) = {
            let guard = self.state.lock().await;
            let mut candidate = guard.data.clone();
            let mut keys = Vec::with_capacity(updates.len());
            for (key, value) in updates {
                let trimmed = key.trim();
                if trimmed.is_empty() {
                    return Err("Imported configuration contains an empty key".to_string());
                }
                let existing = get_existing_for_redaction(&guard.data, trimmed);
                if let Some(hit) = find_redacted_overwrite(existing, value, trimmed) {
                    return Err(format!(
                        "Refusing to overwrite live value at '{hit}' with '[REDACTED]' placeholder"
                    ));
                }
                set_by_dot_path(&mut candidate, trimmed, value.clone())?;
                keys.push(trimmed.to_string());
            }
            if let Some(ai) = candidate.get("ai") {
                if !ai.is_object() {
                    return Err("Invalid imported configuration: 'ai' must be an object".to_string());
                }
                if let Some(models) = ai.get("models") {
                    if !models.is_array() {
                        return Err(
                            "Invalid imported configuration: 'ai.models' must be an array"
                                .to_string(),
                        );
                    }
                }
                if let Some(policy) = ai.get("compaction").filter(|p| !p.is_null()) {
                    serde_json::from_value::<flint_kernel::CompactionConfig>(policy.clone())
                        .map_err(|err| format!("Invalid ai.compaction configuration: {err}"))?;
                }
            }
            if let Some(level) = candidate
                .pointer("/app/logging/level")
                .and_then(Value::as_str)
            {
                const VALID_LEVELS: &[&str] = &["trace", "debug", "info", "warn", "error", "off"];
                if !VALID_LEVELS.contains(&level.to_ascii_lowercase().as_str()) {
                    return Err(format!(
                        "Invalid imported configuration: unknown app.logging.level '{level}'"
                    ));
                }
            }
            if candidate.get("product_id").is_none() {
                fill_missing(&mut candidate, schema_defaults());
            }
            if keys.iter().any(|k| matches!(k.as_str(), "ai" | "ai.models" | "ai.default_models")) {
                let models = validate_model_write(&guard.data, &mut candidate, false)?;
                let explicit = updates.iter().any(|(key, value)| {
                    key.trim() == "ai.default_models" || (key.trim() == "ai" && value.get("default_models").is_some())
                });
                if !explicit {
                    reconcile_selectors(&mut candidate, models)?;
                }
            }
            (candidate, keys)
        };
        let disk_path = self.path.clone();
        let disk_value = next.clone();
        let backup = tokio::task::spawn_blocking(move || {
            let backup = if disk_path.exists() {
                Some(backup_before_change(&disk_path, "pre-import")?)
            } else {
                None
            };
            atomic_write_json(&disk_path, &disk_value)?;
            Ok::<_, String>(backup)
        })
        .await
        .map_err(|err| format!("Config import write task failed: {err}"))??;
        let new_revision = {
            let mut guard = self.state.lock().await;
            guard.data = next;
            guard.load_state = ConfigLoadState::Loaded;
            guard.revision += 1;
            guard.revision
        };
        drop(_io_guard);
        self.sync_global_config_manager().await;

        events.emit(
            "config://changed",
            serde_json::json!({
                "path": Value::Null,
                "importedKeys": imported_keys,
                "revision": new_revision,
            }),
        );
        Ok((imported_keys, backup))
    }

    pub async fn reset_path(
        &self,
        path: Option<&str>,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        self.reset_with_backup(path, events).await.map(|_| ())
    }

    async fn reset_with_backup(
        &self,
        path: Option<&str>,
        events: &DaemonEventBus,
    ) -> Result<Option<PathBuf>, String> {
        let normalized = path.map(str::trim).filter(|p| !p.is_empty());
        let _io_guard = self.io_lock.lock().await;
        let next = if let Some(dot_path) = normalized {
            self.ensure_writable_locked().await?;
            let guard = self.state.lock().await;
            let mut candidate = guard.data.clone();
            if !remove_by_dot_path(&mut candidate, dot_path)? {
                return Ok(None);
            }
            if matches!(dot_path, "ai.models" | "ai.default_models") {
                let models = validate_model_write(&guard.data, &mut candidate, true)?;
                reconcile_selectors(&mut candidate, models)?;
            }
            candidate
        } else {
            Value::Object(Map::new())
        };
        let disk_path = self.path.clone();
        let disk_value = next.clone();
        let full_reset = normalized.is_none();
        let backup = tokio::task::spawn_blocking(move || {
            let backup = full_reset.then(|| backup_before_full_reset(&disk_path)).transpose()?;
            atomic_write_json(&disk_path, &disk_value)?;
            Ok::<_, String>(backup)
        })
        .await
        .map_err(|err| format!("Config reset write task failed: {err}"))??;
        let new_revision = {
            let mut guard = self.state.lock().await;
            guard.data = next;
            guard.load_state = ConfigLoadState::Loaded;
            guard.revision += 1;
            guard.revision
        };
        drop(_io_guard);
        self.sync_global_config_manager().await;

        events.emit(
            "config://changed",
            serde_json::json!({
                "path": normalized,
                "reset": true,
                "revision": new_revision,
            }),
        );
        Ok(backup)
    }

    pub async fn reload(&self) -> Result<Value, String> {
        let _io_guard = self.io_lock.lock().await;
        let disk_path = self.path.clone();
        let (reloaded, reloaded_state) =
            tokio::task::spawn_blocking(move || load_config_file(&disk_path))
                .await
                .map_err(|err| format!("Config reload task failed: {err}"))?;
        if let ConfigLoadState::Unreadable(reason) = reloaded_state {
            let mut guard = self.state.lock().await;
            guard.load_state = ConfigLoadState::Unreadable(reason.clone());
            return Err(reason);
        }
        {
            let mut guard = self.state.lock().await;
            guard.data = reloaded.clone();
            guard.load_state = reloaded_state;
            guard.revision += 1;
        }
        drop(_io_guard);
        self.sync_global_config_manager().await;
        Ok(reloaded)
    }
}

/// Registers config JSON-RPC commands (`get_config`, `get_configs`, `set_config`,
/// `get_all_config`, `reset_config`, `reload_config`).
pub fn register_config_commands(router: &mut DaemonRouter, store: Arc<ConfigStore>) {
    let secrets = Arc::new(crate::config_v2::SettingsSecretStore::from_config_store(
        Arc::clone(&store),
    ));
    register_config_commands_with_secrets(router, store, secrets);
}

/// Registers config JSON-RPC commands using a shared [`SettingsSecretStore`] bound
/// to the real runtime credential backends (`ChatAiStore` + `ConfigStore`).
pub fn register_config_commands_with_secrets(
    router: &mut DaemonRouter,
    store: Arc<ConfigStore>,
    secrets: Arc<crate::config_v2::SettingsSecretStore>,
) {
    {
        let store = Arc::clone(&store);
        router.register("get_config", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let path = req.get("path").and_then(Value::as_str);
                // `skipRetryOnNotFound` is accepted as part of the wire contract;
                // missing paths always return `"Config path not found: '<path>'"`
                // so `isExpectedTauriRequestError` and `ConfigAPI.getConfig` match it.
                let _skip_retry = req
                    .get("skipRetryOnNotFound")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                store.get_path(path).await
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("get_configs", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let paths = req
                    .get("paths")
                    .and_then(Value::as_array)
                    .ok_or_else(|| "Missing 'paths' array parameter".to_string())?
                    .iter()
                    .map(|v| {
                        v.as_str()
                            .map(str::to_string)
                            .ok_or_else(|| "All entries in 'paths' must be strings".to_string())
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                let map = store.get_paths(&paths).await?;
                Ok(Value::Object(map))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("set_config", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let path = req
                    .get("path")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing 'path' parameter".to_string())?;
                let value = req
                    .get("value")
                    .cloned()
                    .ok_or_else(|| "Missing 'value' parameter".to_string())?;
                store.set_checked(path, value, req.get("expectedModels"), &events).await?;
                Ok(Value::String("Configuration updated successfully".to_string()))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("get_all_config", move |_params, _events| {
            let store = Arc::clone(&store);
            async move { Ok(store.get_all().await) }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("reset_config", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let path = match req.get("path") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(path)) if !path.trim().is_empty() => Some(path.as_str()),
                    _ => return Err("Expected a non-empty config path or no path for a full reset".into()),
                };
                store.reset_path(path, &events).await?;
                Ok(Value::String("Configuration reset".to_string()))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        // A distinct command lets newer clients fail closed on a host whose legacy
        // reset_config can overwrite the file without a verified rollback copy.
        router.register("reset_config_with_backup", move |_params, events| {
            let store = Arc::clone(&store);
            async move {
                let backup = store.reset_with_backup(None, &events).await?
                    .ok_or_else(|| "Missing full-reset backup receipt".to_string())?;
                Ok(serde_json::json!({ "backupPath": backup.to_string_lossy() }))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        crate::config_v2::register_config_v2_commands_with_secrets(
            router,
            Arc::clone(&store),
            secrets,
        );
        router.register("reload_config", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let _ = store.reload().await?;
                Ok(Value::Null)
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    static TEST_DIR_SEQ: AtomicUsize = AtomicUsize::new(0);

    fn fresh_temp_config_path(label: &str) -> PathBuf {
        let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "flint-daemon-rpc-config-{label}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        dir.join("config").join("app.json")
    }

    #[tokio::test]
    async fn empty_partial_resets_are_noops_but_invalid_parents_are_errors() {
        let path = fresh_temp_config_path("partial-empty");
        let events = DaemonEventBus::new(8);
        let mut rx = events.subscribe();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        for contents in [None, Some("{}"), Some(r#"{"ai":{}}"#)] {
            if let Some(text) = contents { fs::write(&path, text).unwrap(); }
            let store = ConfigStore::new(path.clone());
            for key in ["ai.models", "ai.default_models"] {
                store.reset_path(Some(key), &events).await.unwrap();
            }
            assert_eq!(fs::read_to_string(&path).ok().as_deref(), contents);
        }
        fs::write(&path, r#"{"ai":false}"#).unwrap();
        let store = ConfigStore::new(path.clone());
        assert!(store.reset_path(Some("ai.models"), &events).await.is_err());
        assert!(rx.try_recv().is_err());
        fs::remove_dir_all(path.parent().unwrap().parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn utf8_bom_loads_and_saves_without_accepting_broken_json() {
        use serde_json::json;
        let path = fresh_temp_config_path("bom");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let events = DaemonEventBus::new(8);
        fs::write(&path, "\u{feff}{\"custom\":\"保留\"}").unwrap();
        let store = ConfigStore::new(path.clone());
        assert_eq!(store.get_path(Some("custom")).await.unwrap(), "保留");
        store.set_path("ai.models", json!([{"id":"one","enabled":true}]), &events).await.unwrap();
        let persisted: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(persisted["custom"], "保留");
        assert_eq!(persisted["ai"]["default_models"]["primary"], "one");
        fs::write(&path, "\u{feff}{").unwrap();
        let broken = ConfigStore::new(path.clone());
        assert!(broken.set_path("ai.models", json!([]), &events).await.is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "\u{feff}{");
        fs::remove_dir_all(path.parent().unwrap().parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn whole_ai_explicit_defaults_still_enforce_snapshot_routes_and_pool_epochs() {
        use serde_json::json;
        let path = fresh_temp_config_path("whole-ai");
        let store = ConfigStore::new(path.clone());
        let events = DaemonEventBus::new(8);
        let section = |account: &str, revision: u64| json!({
            "models":[{"id":"a","enabled":true,"auth":{"type":"subscription_pool",
                "provider":"codex","accounts":[account],"revision":revision}}],
            "default_models":{"primary":null}
        });
        let first = section("one", 7);
        store.set_checked("ai", first.clone(), Some(&json!([])), &events).await.unwrap();
        store.set_checked("ai", section("two", 7), Some(&first["models"]), &events).await.unwrap();
        let committed = store.get_path(Some("ai")).await.unwrap();
        assert_eq!(committed, section("two", 8));
        let bytes = fs::read(&path).unwrap();
        let stale = store.set_checked("ai", section("three", 8), Some(&first["models"]), &events).await.unwrap_err();
        assert!(stale.contains("SUBSCRIPTION_ACCOUNT_POOL_CONFLICT"));
        assert!(store.set_path("ai", first, &events).await.unwrap_err().contains("SUBSCRIPTION_ACCOUNT_POOL_CONFLICT"));
        let mut bad = committed.clone();
        bad["models"][0]["channel_routing"] = json!({"version":1,"fallback_model_ids":["missing"]});
        assert!(store.set_path("ai", bad, &events).await.is_err());
        assert_eq!(store.get_path(Some("ai")).await.unwrap(), committed);
        assert_eq!(fs::read(&path).unwrap(), bytes);
        fs::remove_dir_all(path.parent().unwrap().parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn fresh_models_rpc_roundtrip_reconciles_and_rejects_stale_writer() {
        use serde_json::json;
        let path = fresh_temp_config_path("first-model");
        let store = Arc::new(ConfigStore::new(path.clone()));
        let mut router = DaemonRouter::new();
        register_config_commands(&mut router, store.clone());
        let events = DaemonEventBus::new(16);
        let batch = router.dispatch("get_configs", json!({"request":{"paths":[
            "ai.models", "ai.default_models", "ai.task_models", "ai.agent_model_defaults",
            "app.flow_chat", "app.project_defaults", "app.assistant_default_sessions",
            "app.skill_market", "ai.btw", "ai.model_routing", "editor", "media", "memories"
        ]}}), events.clone()).await.result.unwrap();
        assert_eq!(batch["ai.models"], json!([]));
        assert_eq!(batch["ai.agent_model_defaults"]["mode"], "primary");
        assert!(!path.exists());
        let models = json!([
            {"id":"disabled","enabled":false,"capabilities":["text_chat"]},
            {"id":"first","enabled":true,"capabilities":["text_chat"],"extra":"keep"}
        ]);
        let request = json!({"request":{"path":"ai.models","value":models,"expectedModels":[]}});
        let saved = router.dispatch("set_config", request.clone(), events.clone()).await;
        assert!(saved.error.is_none(), "{:?}", saved.error.map(|e| e.message));
        let stale = router.dispatch("set_config", request, events.clone()).await;
        assert!(stale.error.unwrap().message.contains("SUBSCRIPTION_ACCOUNT_POOL_CONFLICT"));
        let reopened = ConfigStore::new(path.clone());
        assert_eq!(reopened.get_path(Some("ai.models")).await.unwrap(), models);
        let typed: GlobalConfig = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(typed.ai.default_models.primary.as_deref(), Some("first"));
        assert!(typed.ai.default_models.fast.is_none());
        reopened.reset_path(Some("ai.models"), &events).await.unwrap();
        assert_eq!(reopened.get_path(Some("ai.models")).await.unwrap(), json!([]));
        assert!(reopened.get_path(Some("ai.default_models")).await.unwrap()["primary"].is_null());
        fs::remove_dir_all(path.parent().unwrap().parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn missing_file_import_and_reset_are_safe() {
        use serde_json::json;
        let events = DaemonEventBus::new(8);
        for reset in [true, false] {
            let path = fresh_temp_config_path("empty-change");
            let store = ConfigStore::new(path.clone());
            if reset {
                let receipt = store.reset_with_backup(None, &events).await.unwrap().unwrap();
                assert_eq!(fs::read(receipt).unwrap(), b"{}");
            } else {
                let input = json!({"ai.models":[{"id":"chat","enabled":true,"capabilities":["text_chat"]}]});
                assert!(store.import_atomic(input.as_object().unwrap(), &events).await.unwrap().1.is_none());
                assert_eq!(store.get_path(Some("ai.default_models.primary")).await.unwrap(), "chat");
            }
            fs::remove_dir_all(path.parent().unwrap().parent().unwrap()).unwrap();
        }
    }

    #[tokio::test]
    async fn config_roundtrip_dot_paths_persistence_and_events() {
        let path = fresh_temp_config_path("roundtrip");
        let store = Arc::new(ConfigStore::new(path.clone()));
        let mut router = DaemonRouter::new();
        register_config_commands(&mut router, Arc::clone(&store));

        let events = DaemonEventBus::new(32);
        let mut rx = events.subscribe();

        // Missing path returns exact expected error matching ConfigAPI / tauri-adapter.
        let missing = router
            .dispatch(
                "get_config",
                serde_json::json!({
                    "request": { "path": "appearance.selection", "skipRetryOnNotFound": true }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(
            missing.error.as_ref().map(|e| e.message.as_str()),
            Some("Config path not found: 'appearance.selection'")
        );

        // Set nested dot-path and verify disk persistence + event emission.
        let set_resp = router
            .dispatch(
                "set_config",
                serde_json::json!({
                    "request": {
                        "path": "appearance.selection",
                        "value": { "theme": "flint-dark", "density": "compact" }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(set_resp.error.is_none());

        let emitted = rx.recv().await.expect("expected config://changed event");
        assert_eq!(emitted.event, "config://changed");
        assert_eq!(emitted.payload["path"], "appearance.selection");
        assert_eq!(emitted.payload["value"]["theme"], "flint-dark");

        // Read back nested leaf and whole object.
        let leaf = router
            .dispatch(
                "get_config",
                serde_json::json!({ "request": { "path": "appearance.selection.theme" } }),
                events.clone(),
            )
            .await;
        assert_eq!(leaf.result, Some(Value::String("flint-dark".to_string())));

        let all = router
            .dispatch("get_all_config", serde_json::json!({}), events.clone())
            .await;
        assert_eq!(
            all.result.as_ref().unwrap()["appearance"]["selection"]["density"],
            "compact"
        );

        // New ConfigStore instance reloads from disk atomically written file.
        let reloaded = ConfigStore::new(path.clone());
        assert_eq!(
            reloaded
                .get_path(Some("appearance.selection.theme"))
                .await
                .unwrap(),
            Value::String("flint-dark".to_string())
        );

        // Reset specific path removes leaf and emits config://changed.
        let reset_leaf = router
            .dispatch(
                "reset_config",
                serde_json::json!({ "request": { "path": "appearance.selection.density" } }),
                events.clone(),
            )
            .await;
        assert!(reset_leaf.error.is_none());
        let reset_evt = rx.recv().await.expect("expected reset event");
        assert_eq!(reset_evt.event, "config://changed");
        assert_eq!(reset_evt.payload["reset"], true);
        assert_eq!(reset_evt.payload["path"], "appearance.selection.density");

        let missing_density = router
            .dispatch(
                "get_config",
                serde_json::json!({ "request": { "path": "appearance.selection.density" } }),
                events.clone(),
            )
            .await;
        assert!(missing_density.error.is_some());

        // Full reset clears entire config.
        let reset_all = router
            .dispatch(
                "reset_config",
                serde_json::json!({ "request": {} }),
                events.clone(),
            )
            .await;
        assert!(reset_all.error.is_none());
        assert_eq!(store.get_all().await, serde_json::json!({}));

        let _ = fs::remove_dir_all(path.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn full_reset_backs_up_original_bytes_and_returns_a_unique_receipt() {
        let path = fresh_temp_config_path("verified-reset");
        let config_dir = path.parent().unwrap();
        fs::create_dir_all(config_dir).unwrap();
        // Even a malformed original must be recoverable byte for byte, not
        // replaced with the empty cache that ConfigStore presents on parse error.
        let original = b"broken config\xff\n";
        fs::write(&path, original).unwrap();
        let store = Arc::new(ConfigStore::new(path.clone()));
        let mut router = DaemonRouter::new();
        register_config_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(8);
        let mut rx = events.subscribe();
        let receipt = router.dispatch("reset_config_with_backup", Value::Null, events.clone()).await;
        let backup = PathBuf::from(receipt.result.unwrap()["backupPath"].as_str().unwrap());
        assert_eq!(backup.parent().unwrap(), config_dir.join("backups"));
        assert_eq!(fs::read(&backup).unwrap(), original);
        assert_eq!(serde_json::from_slice::<Value>(&fs::read(&path).unwrap()).unwrap(), serde_json::json!({}));
        assert_eq!(rx.recv().await.unwrap().payload["reset"], true);
        // Older clients calling the legacy RPC get the same safety guarantee.
        let second = router.dispatch("reset_config", Value::Null, events).await;
        assert!(second.error.is_none());
        assert_eq!(fs::read_dir(config_dir.join("backups")).unwrap().count(), 2);
        assert_eq!(fs::read(&backup).unwrap(), original);
        fs::remove_dir_all(config_dir.parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn full_reset_backup_failure_preserves_disk_cache_and_events() {
        let path = fresh_temp_config_path("reset-abort");
        let config_dir = path.parent().unwrap();
        fs::create_dir_all(config_dir).unwrap();
        let original = br#"{ "app": { "language": "en-US" } }"#;
        fs::write(&path, original).unwrap();
        // Deterministic across Windows and privileged test runners: this file
        // prevents creating backups/, without relying on Unix permissions.
        fs::write(config_dir.join("backups"), b"not a directory").unwrap();
        let store = Arc::new(ConfigStore::new(path.clone()));
        let mut router = DaemonRouter::new();
        register_config_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(8);
        let mut rx = events.subscribe();
        for command in ["reset_config_with_backup", "reset_config"] {
            let response = router.dispatch(command, Value::Null, events.clone()).await;
            assert!(response.error.unwrap().message.contains("backup directory"));
            assert_eq!(fs::read(&path).unwrap(), original);
            assert_eq!(store.get_all().await["app"]["language"], "en-US");
            assert!(rx.try_recv().is_err(), "failed reset emitted a change");
        }
        fs::remove_dir_all(config_dir.parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn config_batch_get_configs_returns_all_or_expected_missing_error() {
        let path = fresh_temp_config_path("batch");
        let store = Arc::new(ConfigStore::new(path.clone()));
        let mut router = DaemonRouter::new();
        register_config_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(16);

        store
            .set_path("logging.level", Value::String("debug".to_string()), &events)
            .await
            .unwrap();
        store
            .set_path("app.language", Value::String("en-US".to_string()), &events)
            .await
            .unwrap();

        let batch = router
            .dispatch(
                "get_configs",
                serde_json::json!({
                    "request": { "paths": ["logging.level", "app.language"] }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(
            batch.result,
            Some(serde_json::json!({
                "logging.level": "debug",
                "app.language": "en-US"
            }))
        );

        let batch_missing = router
            .dispatch(
                "get_configs",
                serde_json::json!({
                    "request": { "paths": ["logging.level", "missing.key"], "skipRetryOnNotFound": true }
                }),
                events,
            )
            .await;
        assert_eq!(
            batch_missing.error.as_ref().map(|e| e.message.as_str()),
            Some("Config path not found: 'missing.key'")
        );

        let _ = fs::remove_dir_all(path.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn reload_config_reads_external_disk_changes_into_memory() {
        let path = fresh_temp_config_path("reload");
        let store = Arc::new(ConfigStore::new(path.clone()));
        let mut router = DaemonRouter::new();
        register_config_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(8);

        store
            .set_path("logging.level", Value::String("info".to_string()), &events)
            .await
            .unwrap();

        // Externally update app.json on disk.
        atomic_write_json(
            &path,
            &serde_json::json!({
                "logging": { "level": "trace" },
                "appearance": { "theme": "flint-light" }
            }),
        )
        .unwrap();

        let reload_resp = router
            .dispatch("reload_config", serde_json::json!({}), events.clone())
            .await;
        assert!(reload_resp.error.is_none());
        assert_eq!(reload_resp.result, Some(Value::Null));

        let level = router
            .dispatch(
                "get_config",
                serde_json::json!({ "request": { "path": "logging.level" } }),
                events.clone(),
            )
            .await;
        assert_eq!(level.result, Some(Value::String("trace".to_string())));

        let all = router
            .dispatch("get_all_config", serde_json::json!({}), events)
            .await;
        assert_eq!(
            all.result.as_ref().unwrap()["appearance"]["theme"],
            "flint-light"
        );

        let _ = fs::remove_dir_all(path.parent().unwrap().parent().unwrap());
    }

    #[test]
    fn ssh_workspace_identity_host_and_legacy_helpers_match_tauri_contracts() {
        assert_eq!(
            ssh_workspace_identity_host("devbox-01", None, "/home/dev/app"),
            "devbox-01"
        );
        assert_eq!(
            ssh_workspace_identity_host("devbox-01", Some("ssh-dev@devbox-01"), "/home/dev/app"),
            "devbox-01"
        );
        assert_eq!(
            ssh_workspace_identity_host("devbox-01", Some("ssh-dev@devbox-01:2222"), "/home/dev/app"),
            "devbox-01"
        );
        assert_eq!(
            ssh_workspace_identity_host("devbox-01", Some("ssh-dev@devbox-01#2222"), "/home/dev/app"),
            "devbox-01#2222"
        );
        assert_eq!(
            ssh_workspace_identity_host(
                "devbox-01",
                Some("ssh-dev@devbox-01#2222-container-web"),
                "/home/dev/app"
            ),
            "devbox-01#2222"
        );
        assert_eq!(
            ssh_workspace_identity_host(
                "devbox-01",
                Some("workspace-host-ssh-dev%40devbox-01%232222"),
                "/home/dev/app"
            ),
            "devbox-01#2222"
        );

        assert_eq!(
            build_project_runtime_slug("/Users/alice/Projects/Flint_App"),
            "users-alice-projects-flint-app"
        );

        let roots = FlintStorageRoots::from_test_root(PathBuf::from("/tmp/flint-test"));
        assert_eq!(
            roots.legacy_remote_workspace_sessions_dir("DEVBOX-01", "/home/dev/flint/"),
            PathBuf::from("/tmp/flint-test/flint-home/remote_ssh/devbox-01/home/dev/flint/sessions")
        );
    }

    #[tokio::test]
    async fn unreadable_config_refuses_blind_overwrite_and_preserves_original_file() {
        let dir = std::env::temp_dir().join(format!(
            "flint-daemon-config-guard-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("app.json");
        let original = "{ invalid json that must not be clobbered";
        fs::write(&path, original).unwrap();

        let store = ConfigStore::new(path.clone());
        let events = DaemonEventBus::new(8);

        let err = store
            .set_path("app.language", Value::String("en-US".to_string()), &events)
            .await
            .expect_err("must refuse overwriting corrupt config");
        assert!(err.contains("Refusing to overwrite unreadable config file"));
        assert_eq!(fs::read_to_string(&path).unwrap(), original);

        // Once the file is repaired on disk, writes recover seamlessly without restart.
        fs::write(&path, r#"{"ai":{"defaultModel":"gemini"}}"#).unwrap();
        store
            .set_path("app.language", Value::String("zh-CN".to_string()), &events)
            .await
            .expect("should recover once readable");
        let saved: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["ai"]["defaultModel"], "gemini");
        assert_eq!(saved["app"]["language"], "zh-CN");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn custom_headers_are_redacted_in_model_provider_and_leaf_events() {
        use serde_json::json;
        let path = fresh_temp_config_path("header-events");
        let store = ConfigStore::new(path.clone());
        let events = DaemonEventBus::new(8);
        let mut rx = events.subscribe();
        let headers = json!({"X-Auth":"secret-val", "X-Api-Key":"fixture-key", "Authorization":"fixture-auth"});
        let models = json!([{"id":"one","custom_headers":headers}]);
        for (key, value, pointer) in [
            ("ai.models", models.clone(), "/value/0/custom_headers"),
            ("ai.providers.demo", json!({"customHeaders":headers}), "/value/customHeaders"),
            ("ai.providers.demo.customHeaders.X-Auth", json!("secret-val"), "/value"),
            ("ai.providers.demo.CUSTOM_HEADERS", headers.clone(), "/value"),
        ] {
            store.set_path(key, value.clone(), &events).await.unwrap();
            let event = rx.try_recv().unwrap();
            assert_eq!(event.event, "config://changed");
            assert_eq!(event.payload.pointer(pointer), Some(&json!("[REDACTED]")));
            for secret in ["secret-val", "fixture-key", "fixture-auth"] {
                assert!(!event.payload.to_string().contains(secret));
            }
            assert_eq!(store.get_path(Some(key)).await.unwrap(), value);
        }
        let import = json!({"ai.models":redact_sensitive_config(&models)});
        assert!(store.import_atomic(import.as_object().unwrap(), &events).await.is_err());
        assert_eq!(store.get_path(Some("ai.models")).await.unwrap(), models);
        fs::remove_dir_all(path.parent().unwrap().parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn import_atomic_refuses_redacted_custom_headers_across_aliases_and_reordering() {
        use serde_json::json;
        let path = fresh_temp_config_path("header-alias-reorder");
        let store = ConfigStore::new(path.clone());
        let events = DaemonEventBus::new(16);
        let mut rx = events.subscribe();

        let headers = json!({"X-Auth": "secret-val", "Authorization": "Bearer live-tok"});
        let initial_models = json!([
            {
                "id": "one",
                "api_key": "sk-live-one",
                "custom_headers": headers.clone(),
            },
            {
                "id": "two",
                "api_key": "sk-live-two",
            }
        ]);
        store
            .set_path("ai.models", initial_models.clone(), &events)
            .await
            .unwrap();
        let _ = rx.try_recv().unwrap();

        let initial_provider = json!({"custom_headers": headers.clone()});
        store
            .set_path("ai.providers.demo", initial_provider.clone(), &events)
            .await
            .unwrap();
        let _ = rx.try_recv().unwrap();

        let disk_before = fs::read_to_string(&path).unwrap();

        let rejected_imports = [
            // Same index, alias switched custom_headers -> customHeaders with container placeholder
            json!({
                "ai.models": [
                    {"id": "one", "api_key": "sk-live-one", "customHeaders": "[REDACTED]"},
                    {"id": "two", "api_key": "sk-live-two"}
                ]
            }),
            // Reordered models with snake_case container placeholder
            json!({
                "ai.models": [
                    {"id": "two", "api_key": "sk-live-two"},
                    {"id": "one", "api_key": "sk-live-one", "custom_headers": "[REDACTED]"}
                ]
            }),
            // Reordered models + alias switched customHeaders container placeholder
            json!({
                "ai.models": [
                    {"id": "two", "api_key": "sk-live-two"},
                    {"id": "one", "api_key": "sk-live-one", "customHeaders": "[REDACTED]"}
                ]
            }),
            // Reordered models + alias switched nested header value placeholder
            json!({
                "ai.models": [
                    {"id": "two", "api_key": "sk-live-two"},
                    {"id": "one", "api_key": "sk-live-one", "customHeaders": {"X-Auth": "[REDACTED]"}}
                ]
            }),
            // Reordered models + alias switched api_key -> apiKey placeholder
            json!({
                "ai.models": [
                    {"id": "two", "api_key": "sk-live-two"},
                    {"id": "one", "apiKey": "[REDACTED]", "custom_headers": headers.clone()}
                ]
            }),
            // Dotted provider path with alias switched container placeholder
            json!({
                "ai.providers.demo.customHeaders": "[REDACTED]"
            }),
            // Dotted provider path with alias switched nested header value placeholder
            json!({
                "ai.providers.demo.customHeaders": {"X-Auth": "[REDACTED]"}
            }),
        ];

        for payload in rejected_imports {
            let err = store
                .import_atomic(payload.as_object().unwrap(), &events)
                .await
                .expect_err("redacted placeholder import must be refused");
            assert!(err.contains("[REDACTED]"), "unexpected error: {err}");
            assert!(
                rx.try_recv().is_err(),
                "refused import must not emit config://changed"
            );
            assert_eq!(store.get_path(Some("ai.models")).await.unwrap(), initial_models);
            assert_eq!(
                store.get_path(Some("ai.providers.demo")).await.unwrap(),
                initial_provider
            );
            assert_eq!(fs::read_to_string(&path).unwrap(), disk_before);
        }

        // Valid reordered import with real header values succeeds and emits a change event.
        let valid_reordered = json!({
            "ai.models": [
                {"id": "two", "api_key": "sk-live-two"},
                {"id": "one", "api_key": "sk-live-one", "customHeaders": {"X-Auth": "fresh-val"}}
            ]
        });
        store
            .import_atomic(valid_reordered.as_object().unwrap(), &events)
            .await
            .expect("valid reordered import should succeed");
        let evt = rx.try_recv().expect("valid import should emit config://changed");
        assert_eq!(evt.event, "config://changed");
        assert_eq!(
            store.get_path(Some("ai.models")).await.unwrap(),
            valid_reordered["ai.models"]
        );

        fs::remove_dir_all(path.parent().unwrap().parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn import_atomic_backs_up_validates_and_redacts_changed_events() {
        let dir = std::env::temp_dir().join(format!(
            "flint-daemon-config-import-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("app.json");
        fs::write(
            &path,
            r#"{"ai":{"api_key":"sk-live-secret","models":[]},"app":{"language":"zh-CN"}}"#,
        )
        .unwrap();

        let store = ConfigStore::new(path.clone());
        let events = DaemonEventBus::new(16);
        let mut rx = events.subscribe();

        // Key sensitivity preserves harmless UI words and redacts secrets.
        assert!(!is_sensitive_config_key("keybindings"));
        assert!(!is_sensitive_config_key("keyboard"));
        assert!(is_sensitive_config_key("api_key"));
        assert!(is_sensitive_config_key("authorization"));
        assert!(is_sensitive_config_key("cookie"));
        assert_eq!(
            redact_config_value_for_path("ai.api_key", &Value::String("sk-live".into())),
            Value::String("[REDACTED]".into())
        );

        // set_path emits redacted payload.
        store
            .set_path("ai.api_key", Value::String("sk-new-secret".into()), &events)
            .await
            .unwrap();
        let evt = rx.try_recv().unwrap();
        assert_eq!(evt.event, "config://changed");
        assert_eq!(evt.payload["value"], Value::String("[REDACTED]".into()));

        // import_atomic refuses [REDACTED] overwriting a live secret.
        let mut bad_redact = Map::new();
        bad_redact.insert(
            "ai".to_string(),
            serde_json::json!({"api_key": "[REDACTED]", "models": []}),
        );
        let err = store.import_atomic(&bad_redact, &events).await.unwrap_err();
        assert!(err.contains("[REDACTED]"));

        // import_atomic refuses invalid ai shape without partial writes.
        let mut bad_shape = Map::new();
        bad_shape.insert("app".to_string(), serde_json::json!({"language": "en-US"}));
        bad_shape.insert("ai".to_string(), Value::String("not-an-object".into()));
        assert!(store.import_atomic(&bad_shape, &events).await.is_err());
        let persisted: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(persisted["app"]["language"], "zh-CN");
        assert_eq!(persisted["ai"]["api_key"], "sk-new-secret");

        // Valid import creates a pre-import backup and commits atomically.
        let mut valid = Map::new();
        valid.insert("app".to_string(), serde_json::json!({"language": "en-US", "logging": {"level": "debug"}}));
        let (keys, backup) = store.import_atomic(&valid, &events).await.unwrap();
        assert_eq!(keys, vec!["app".to_string()]);
        assert!(backup.expect("expected pre-import backup").exists());
        let after: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(after["app"]["language"], "en-US");
        assert_eq!(after["app"]["logging"]["level"], "debug");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn real_app_json_model_add_roundtrip_with_expected_models_succeeds() {
        use serde_json::json;
        let path = fresh_temp_config_path("real-app-json-add-model");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let initial_models = json!([
            {
                "id": "model-1",
                "name": "claude",
                "model_name": "model-one",
                "provider": "openai",
                "base_url": "https://example.invalid/v1",
                "request_url": "https://example.invalid/v1/chat/completions",
                "api_key": "sk-fixture",
                "auth": { "type": "api_key" },
                "enabled": true,
                "category": "multimodal",
                "capabilities": ["text_chat", "image_understanding", "function_calling"],
                "context_window": 400000,
                "max_tokens": null,
                "custom_headers_mode": null,
                "custom_request_body_mode": null,
                "inline_think_in_text": true,
                "skip_ssl_verify": false,
                "reasoning": { "catalog": { "source": "auto" }, "presets": [] },
                "reasoning_off_strategy": "reasoning_effort_none",
                "supported_reasoning_efforts": ["none", "low", "medium", "high", "xhigh", "max"],
                "recommended_for": [],
                "metadata": { "provider_instance_id": "provider_fixture_1" }
            }
        ]);
        let doc = json!({
            "product_id": "flint",
            "schema_version": 1,
            "ai": {
                "models": initial_models,
                "task_models": {},
                "default_models": {
                    "primary": "model-1",
                    "fast": null,
                    "economy": null,
                    "search": null,
                    "image_understanding": null,
                    "image_generation": null,
                    "speech_recognition": null
                },
                "agent_model_defaults": {
                    "mode": "primary",
                    "subagents": {
                        "default": { "kind": "fixed", "model_id": "fast" },
                        "builtin": { "ResearchSpecialist": { "kind": "inherit" } },
                        "fork": { "kind": "inherit" }
                    }
                },
                "agent_model_selections": {
                    "mode": { "kind": "model", "model_ref": "model-1" },
                    "subagents": {
                        "default": { "kind": "model", "model_ref": "fast" },
                        "builtin": { "ResearchSpecialist": { "kind": "inherit" } },
                        "fork": { "kind": "inherit" }
                    }
                }
            }
        });
        fs::write(&path, serde_json::to_string_pretty(&doc).unwrap()).unwrap();
        let store = ConfigStore::new(path.clone());
        let events = DaemonEventBus::new(8);
        let read_models = store.get_path(Some("ai.models")).await.unwrap();
        let mut next_models = read_models.as_array().unwrap().clone();
        next_models.push(json!({
            "id": "model-two",
            "name": "claude",
            "model_name": "model-two",
            "provider": "openai",
            "base_url": "https://example.invalid/v1",
            "request_url": "https://example.invalid/v1/chat/completions",
            "api_key": "sk-fixture",
            "auth": { "type": "api_key" },
            "enabled": true,
            "category": "general_chat",
            "capabilities": ["text_chat", "function_calling"],
            "context_window": 200000,
            "inline_think_in_text": true,
            "skip_ssl_verify": false,
            "recommended_for": [],
            "metadata": { "provider_instance_id": "provider_fixture_1" }
        }));
        store
            .set_checked("ai.models", Value::Array(next_models), Some(&read_models), &events)
            .await
            .expect("adding a model with real app.json shape and expectedModels must succeed");
        let committed = store.get_path(Some("ai.models")).await.unwrap();
        assert_eq!(committed.as_array().unwrap().len(), 2);
        let _ = fs::remove_dir_all(path.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn set_checked_rejects_redacted_overwrite_and_import_atomic_bumps_revision() {
        use serde_json::json;
        let path = fresh_temp_config_path("set-redacted-and-rev");
        let store = ConfigStore::new(path.clone());
        let events = DaemonEventBus::new(8);

        store
            .set_path("ai.proxy.password", json!("super-secret-pw"), &events)
            .await
            .unwrap();
        let err = store
            .set_path("ai.proxy.password", json!("[REDACTED]"), &events)
            .await
            .expect_err("set_checked must refuse [REDACTED] placeholder over live secret");
        assert!(err.contains("[REDACTED]"), "unexpected error: {err}");
        assert_eq!(
            store.get_path(Some("ai.proxy.password")).await.unwrap(),
            json!("super-secret-pw")
        );

        // Explicit empty string clearing must remain allowed.
        store
            .set_path("ai.proxy.password", json!(""), &events)
            .await
            .expect("empty string clear must stay allowed");
        assert_eq!(
            store.get_path(Some("ai.proxy.password")).await.unwrap(),
            json!("")
        );

        let rev_before = store.state.lock().await.revision;
        let mut updates = Map::new();
        updates.insert("app.logging.level".to_string(), json!("warn"));
        store.import_atomic(&updates, &events).await.unwrap();
        let rev_after = store.state.lock().await.revision;
        assert_eq!(rev_after, rev_before + 1);
        let _ = fs::remove_dir_all(path.parent().unwrap().parent().unwrap());
    }
}

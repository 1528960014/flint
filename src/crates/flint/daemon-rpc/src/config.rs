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

fn get_by_dot_path<'a>(root: &'a Value, path: &str) -> Option<&'a Value> {
    let segments = parse_dot_path(path).ok()?;
    let mut cursor = root;
    for segment in segments {
        cursor = cursor.as_object()?.get(segment)?;
    }
    Some(cursor)
}

fn set_by_dot_path(root: &mut Value, path: &str, value: Value) -> Result<(), String> {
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
            *entry = Value::Object(Map::new());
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

fn remove_by_dot_path(root: &mut Value, path: &str) -> Result<bool, String> {
    let segments = parse_dot_path(path)?;
    let mut cursor = root;
    for segment in &segments[..segments.len() - 1] {
        let Some(next) = cursor.as_object_mut().and_then(|map| map.get_mut(*segment)) else {
            return Ok(false);
        };
        cursor = next;
    }
    let leaf = segments[segments.len() - 1];
    Ok(cursor
        .as_object_mut()
        .and_then(|map| map.remove(leaf))
        .is_some())
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ConfigLoadState {
    Missing,
    Loaded,
    Unreadable(String),
}

struct ConfigRuntimeState {
    data: Value,
    load_state: ConfigLoadState,
}

fn load_config_file(path: &Path) -> (Value, ConfigLoadState) {
    match fs::read_to_string(path) {
        Ok(content) => match serde_json::from_str::<Value>(&content) {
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
    let original = fs::read(path).map_err(|err| {
        format!("Operation aborted: cannot read '{}' for rollback backup: {err}", path.display())
    })?;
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

pub(crate) fn is_sensitive_config_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "keyboard" | "hotkey" | "hotkeys" | "keyword" | "keywords" | "keybinding" | "keybindings"
    ) {
        return false;
    }
    lower.contains("secret")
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

fn find_redacted_overwrite(existing: Option<&Value>, incoming: &Value, path: &str) -> Option<String> {
    match incoming {
        Value::String(s) if s == "[REDACTED]" => {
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
                if let Some(hit) =
                    find_redacted_overwrite(existing_obj.and_then(|o| o.get(k)), v, &child_path)
                {
                    return Some(hit);
                }
            }
            None
        }
        Value::Array(items) => {
            let existing_arr = existing.and_then(Value::as_array);
            for (idx, item) in items.iter().enumerate() {
                let child_path = format!("{path}[{idx}]");
                if let Some(hit) =
                    find_redacted_overwrite(existing_arr.and_then(|a| a.get(idx)), item, &child_path)
                {
                    return Some(hit);
                }
            }
            None
        }
        _ => None,
    }
}

/// Thread-safe, atomically persisted JSON configuration store.
pub struct ConfigStore {
    path: PathBuf,
    state: Mutex<ConfigRuntimeState>,
    io_lock: Mutex<()>,
}

impl ConfigStore {
    /// Creates a store backed by an explicit config file path (ideal for hermetic tests).
    pub fn new(path: PathBuf) -> Self {
        let (data, load_state) = load_config_file(&path);
        Self {
            path,
            state: Mutex::new(ConfigRuntimeState { data, load_state }),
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
    async fn ensure_writable_locked(&self) -> Result<(), String> {
        let needs_recheck = {
            let guard = self.state.lock().await;
            matches!(guard.load_state, ConfigLoadState::Unreadable(_))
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
            Some(dot_path) => get_by_dot_path(&guard.data, dot_path)
                .cloned()
                .ok_or_else(|| format!("Config path not found: '{dot_path}'")),
        }
    }

    pub async fn get_paths(&self, paths: &[String]) -> Result<Map<String, Value>, String> {
        let guard = self.state.lock().await;
        let mut out = Map::new();
        for path in paths {
            let trimmed = path.trim();
            if out.contains_key(trimmed) {
                continue;
            }
            let value = get_by_dot_path(&guard.data, trimmed)
                .cloned()
                .ok_or_else(|| format!("Config path not found: '{trimmed}'"))?;
            out.insert(trimmed.to_string(), value);
        }
        Ok(out)
    }

    async fn sync_global_config_manager(&self) {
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
        let trimmed = path.trim();
        let _io_guard = self.io_lock.lock().await;
        self.ensure_writable_locked().await?;
        let next = {
            let guard = self.state.lock().await;
            let mut candidate = guard.data.clone();
            set_by_dot_path(&mut candidate, trimmed, value.clone())?;
            if trimmed == "ai" || trimmed == "ai.compaction" || trimmed.starts_with("ai.compaction.") {
                if let Some(policy) = candidate.pointer("/ai/compaction").filter(|p| !p.is_null()) {
                    serde_json::from_value::<flint_kernel::CompactionConfig>(policy.clone())
                        .map_err(|err| format!("Invalid ai.compaction configuration: {err}"))?;
                }
            }
            candidate
        };
        let disk_path = self.path.clone();
        let disk_value = next.clone();
        tokio::task::spawn_blocking(move || atomic_write_json(&disk_path, &disk_value))
            .await
            .map_err(|err| format!("Config write task failed: {err}"))??;
        {
            let mut guard = self.state.lock().await;
            guard.data = next;
            guard.load_state = ConfigLoadState::Loaded;
        }
        drop(_io_guard);
        self.sync_global_config_manager().await;

        events.emit(
            "config://changed",
            serde_json::json!({
                "path": trimmed,
                "value": redact_config_value_for_path(trimmed, &value),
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
                let existing = get_by_dot_path(&guard.data, trimmed);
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
        {
            let mut guard = self.state.lock().await;
            guard.data = next;
            guard.load_state = ConfigLoadState::Loaded;
        }
        drop(_io_guard);
        self.sync_global_config_manager().await;

        events.emit(
            "config://changed",
            serde_json::json!({
                "path": Value::Null,
                "importedKeys": imported_keys,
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
            let mut candidate = self.state.lock().await.data.clone();
            remove_by_dot_path(&mut candidate, dot_path)?;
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
        {
            let mut guard = self.state.lock().await;
            guard.data = next;
            guard.load_state = ConfigLoadState::Loaded;
        }
        drop(_io_guard);
        self.sync_global_config_manager().await;

        events.emit(
            "config://changed",
            serde_json::json!({
                "path": normalized,
                "reset": true,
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
        }
        drop(_io_guard);
        self.sync_global_config_manager().await;
        Ok(reloaded)
    }
}

/// Registers config JSON-RPC commands (`get_config`, `get_configs`, `set_config`,
/// `get_all_config`, `reset_config`, `reload_config`).
pub fn register_config_commands(router: &mut DaemonRouter, store: Arc<ConfigStore>) {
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
                store.set_path(path, value, &events).await?;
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
}

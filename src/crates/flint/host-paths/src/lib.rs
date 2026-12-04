//! Minimal host path provider contract for Flint-native crates.
//!
//! Keeps Flint crates (`flint-memory2`, `flint-super-agent`, `flint-items`,
//! `flint-mcp-orchestration`, etc.) independent from `openbitfun-core`'s
//! monolithic `PathManager` while letting the desktop/CLI host wire concrete
//! application paths once at startup.

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

/// Read-only view of the host application's standard storage roots.
pub trait FlintHostPaths: Send + Sync {
    /// Product home directory (e.g. `~/.flint`).
    fn product_home_dir(&self) -> PathBuf;

    /// User data directory (e.g. `<userRoot>/data`).
    fn user_data_dir(&self) -> PathBuf;

    /// Returns true if `path` lies inside the local personal-assistant workspace root.
    fn is_local_assistant_workspace_path(&self, path: &str) -> bool;

    /// Resolves the workspace directory for a given assistant id (or default).
    fn resolve_assistant_workspace_dir(
        &self,
        assistant_id: Option<&str>,
        fallback: Option<&str>,
    ) -> PathBuf;
}

pub type HostPathsResolver = fn() -> Result<Arc<dyn FlintHostPaths>, String>;

static HOST_PATHS_RESOLVER: OnceLock<HostPathsResolver> = OnceLock::new();

/// Register the process-wide lazy host path resolver.
///
/// Subsequent calls are harmless no-ops once a resolver is registered.
pub fn register_host_paths_resolver(resolver: HostPathsResolver) {
    let _ = HOST_PATHS_RESOLVER.set(resolver);
}

/// Resolve the active host paths via the registered resolver.
pub fn try_resolve_host_paths() -> Result<Arc<dyn FlintHostPaths>, String> {
    let resolver = HOST_PATHS_RESOLVER.get().ok_or_else(|| {
        "Flint host path resolver is not registered; call openbitfun_core::infrastructure::app_paths::register_flint_host_paths() during host startup".to_string()
    })?;
    resolver()
}

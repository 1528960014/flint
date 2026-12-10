//! Minimal host path and platform primitive contracts for Flint-native crates.
//!
//! Keeps Flint crates (`flint-memory2`, `flint-super-agent`, `flint-items`,
//! `flint-mcp-orchestration`, `flint-channel-sync`, `flint-freehand`, etc.)
//! completely independent from any host-specific monolithic runtime crate.

#[cfg(feature = "confined-fs")]
pub mod confined;

use std::ffi::OsStr;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, OnceLock};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Hidden workspace-local data directory name used by Flint (`.flint`).
pub const fn hidden_data_directory() -> &'static str {
    ".flint"
}

/// Create a synchronous [`Command`] with Windows `CREATE_NO_WINDOW` applied so
/// background helpers never flash a console window on Windows.
pub fn create_command<S: AsRef<OsStr>>(program: S) -> Command {
    let cmd = Command::new(program.as_ref());

    #[cfg(windows)]
    {
        let mut cmd = cmd;
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    }

    #[cfg(not(windows))]
    cmd
}

/// Create a Tokio async [`tokio::process::Command`] with Windows
/// `CREATE_NO_WINDOW` applied.
#[cfg(feature = "tokio-process")]
pub fn create_tokio_command<S: AsRef<OsStr>>(program: S) -> tokio::process::Command {
    let cmd = tokio::process::Command::new(program.as_ref());

    #[cfg(windows)]
    {
        let mut cmd = cmd;
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    }

    #[cfg(not(windows))]
    cmd
}

/// Install the workspace-owned `ring` crypto provider for `rustls`.
///
/// Safe to call repeatedly: `rustls` retains the first process-wide provider.
#[cfg(feature = "tls-provider")]
pub fn ensure_ring_crypto_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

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
        "Flint host path resolver is not registered; call register_host_paths_resolver() during host startup".to_string()
    })?;
    resolver()
}

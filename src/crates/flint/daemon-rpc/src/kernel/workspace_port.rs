//! Transparent Local + Authenticated Remote SSH `WorkspacePort` for `flint-daemon`.
//!
//! Local workspaces use `flint_kernel::LocalWorkspacePort`. Remote SSH workspaces wrap
//! `openbitfun_core::service::remote_ssh::{SSHConnectionManager, RemoteFileService}` via
//! the runtime's `get_remote_workspace_manager()` so every `flint-harness` tool (`Read`, `Edit`,
//! `Write`, `Delete`, `Ls`, `FileStats`, `Glob`, `Grep`, `ExecCommand`, `RunCode`) executes
//! natively on the remote host without installing a remote agent binary.
//!
//! Security invariant (fail-closed):
//! - Never creates or auto-reconnects an SSH session from a workspace catalog entry.
//! - If a request or persisted metadata indicates a remote SSH workspace, and no live
//!   authenticated `SSHConnectionManager` + `RemoteFileService` connection exists for its
//!   `connection_id`, execution fails closed with `NATIVE_SSH_UNBOUND` and never falls back
//!   to `LocalWorkspacePort`.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use async_trait::async_trait;
use flint_kernel::shell::ShellRunResult;
use flint_kernel::transcript::truncate_middle;
use flint_kernel::{
    ExecCommandRequest, GrepMatch, LocalWorkspacePort, WorkspaceDirEntry, WorkspaceError,
    WorkspacePort, WorkspaceStat,
};
use openbitfun_core::service::remote_ssh::{RemoteFileService, SSHConnectionManager};
use tokio_util::sync::CancellationToken;

use super::{has_explicit_ssh_scope, value_str, NATIVE_SSH_UNBOUND};

/// Remote SSH `WorkspacePort` bound to an authenticated, already-connected SSH session.
pub(crate) struct DaemonRemoteSshWorkspacePort {
    connection_id: String,
    root: PathBuf,
    root_posix: String,
    ssh_manager: SSHConnectionManager,
    remote_file_service: RemoteFileService,
}

impl DaemonRemoteSshWorkspacePort {
    pub(crate) fn new(
        connection_id: impl Into<String>,
        remote_root: impl Into<String>,
        ssh_manager: SSHConnectionManager,
        remote_file_service: RemoteFileService,
    ) -> Self {
        let root_posix = normalize_remote_root(&remote_root.into());
        let root = PathBuf::from(&root_posix);
        Self {
            connection_id: connection_id.into(),
            root,
            root_posix,
            ssh_manager,
            remote_file_service,
        }
    }

    pub(crate) fn resolve_remote(&self, path: &Path) -> String {
        resolve_remote_posix_path(&self.root_posix, path)
    }

    async fn ensure_connected(&self) -> Result<(), WorkspaceError> {
        if !self.ssh_manager.is_connected(&self.connection_id).await {
            return Err(WorkspaceError::Remote(format!(
                "SSH connection '{}' is no longer connected",
                self.connection_id
            )));
        }
        Ok(())
    }
}

pub(crate) fn normalize_remote_root(raw: &str) -> String {
    let replaced = raw.trim().replace('\\', "/");
    if replaced.is_empty() {
        "/".to_string()
    } else if replaced == "/" {
        "/".to_string()
    } else {
        replaced.trim_end_matches('/').to_string()
    }
}

pub(crate) fn resolve_remote_posix_path(root_posix: &str, path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let trimmed = raw.trim();
    if trimmed.starts_with('/') {
        trimmed.to_string()
    } else if trimmed.is_empty() || trimmed == "." {
        root_posix.to_string()
    } else {
        let trimmed_root = root_posix.trim_end_matches('/');
        let trimmed_rel = trimmed.trim_start_matches("./");
        if trimmed_root.is_empty() {
            format!("/{trimmed_rel}")
        } else {
            format!("{trimmed_root}/{trimmed_rel}")
        }
    }
}

pub(crate) fn posix_shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

#[async_trait]
impl WorkspacePort for DaemonRemoteSshWorkspacePort {
    fn root_path(&self) -> &Path {
        &self.root
    }

    fn is_remote(&self) -> bool {
        true
    }

    async fn read_file(&self, path: &Path) -> Result<Vec<u8>, WorkspaceError> {
        self.ensure_connected().await?;
        let target = self.resolve_remote(path);
        self.remote_file_service
            .read_file(&self.connection_id, &target)
            .await
            .map_err(|e| WorkspaceError::Remote(e.to_string()))
    }

    async fn write_file(&self, path: &Path, content: &[u8]) -> Result<(), WorkspaceError> {
        self.ensure_connected().await?;
        let target = self.resolve_remote(path);
        if let Some((parent, _)) = target.rsplit_once('/') {
            if !parent.is_empty() {
                let _ = self
                    .remote_file_service
                    .create_dir_all(&self.connection_id, parent)
                    .await;
            }
        }
        self.remote_file_service
            .write_file(&self.connection_id, &target, content)
            .await
            .map_err(|e| WorkspaceError::Remote(e.to_string()))
    }

    async fn remove_file(&self, path: &Path) -> Result<(), WorkspaceError> {
        self.ensure_connected().await?;
        let target = self.resolve_remote(path);
        self.remote_file_service
            .remove_file(&self.connection_id, &target)
            .await
            .map_err(|e| WorkspaceError::Remote(e.to_string()))
    }

    async fn stat(&self, path: &Path) -> Result<WorkspaceStat, WorkspaceError> {
        self.ensure_connected().await?;
        let target = self.resolve_remote(path);
        match self
            .remote_file_service
            .stat(&self.connection_id, &target)
            .await
            .map_err(|e| WorkspaceError::Remote(e.to_string()))?
        {
            Some(entry) => Ok(WorkspaceStat {
                exists: true,
                is_dir: entry.is_dir,
                is_file: entry.is_file,
                size_bytes: entry.size.unwrap_or(0),
            }),
            None => Ok(WorkspaceStat {
                exists: false,
                is_dir: false,
                is_file: false,
                size_bytes: 0,
            }),
        }
    }

    async fn read_dir(&self, path: &Path) -> Result<Vec<WorkspaceDirEntry>, WorkspaceError> {
        self.ensure_connected().await?;
        let target = self.resolve_remote(path);
        let entries = self
            .remote_file_service
            .read_dir(&self.connection_id, &target)
            .await
            .map_err(|e| WorkspaceError::Remote(e.to_string()))?;
        let mut out: Vec<WorkspaceDirEntry> = entries
            .into_iter()
            .map(|e| WorkspaceDirEntry {
                name: e.name,
                path: e.path,
                is_dir: e.is_dir,
                size_bytes: e.size.unwrap_or(0),
            })
            .collect();
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    }

    async fn glob(&self, pattern: &str, max_results: usize) -> Result<Vec<String>, WorkspaceError> {
        self.ensure_connected().await?;
        let root_q = posix_shell_quote(&self.root_posix);
        let pat_q = posix_shell_quote(pattern);
        let cmd = format!(
            "cd {root_q} && (command -v rg >/dev/null 2>&1 && rg --files -g {pat_q} || find . -type f -path './'{pat_q} | sed 's|^\\./||') | head -n {max_results}"
        );
        let (stdout, _stderr, _code) = self
            .ssh_manager
            .execute_command(&self.connection_id, &cmd)
            .await
            .map_err(|e| WorkspaceError::Remote(e.to_string()))?;
        Ok(stdout
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .take(max_results)
            .map(ToString::to_string)
            .collect())
    }

    async fn grep(
        &self,
        pattern: &str,
        subdir: Option<&Path>,
        max_matches: usize,
    ) -> Result<Vec<GrepMatch>, WorkspaceError> {
        self.ensure_connected().await?;
        let base = subdir
            .map(|s| self.resolve_remote(s))
            .unwrap_or_else(|| self.root_posix.clone());
        let base_q = posix_shell_quote(&base);
        let pat_q = posix_shell_quote(pattern);
        let cmd = format!(
            "cd {base_q} && (command -v rg >/dev/null 2>&1 && rg -n --no-heading --color=never -e {pat_q} . || grep -rnE -- {pat_q} .) | head -n {max_matches}"
        );
        let (stdout, _stderr, _code) = self
            .ssh_manager
            .execute_command(&self.connection_id, &cmd)
            .await
            .map_err(|e| WorkspaceError::Remote(e.to_string()))?;

        let mut matches = Vec::new();
        for line in stdout.lines() {
            let mut parts = line.splitn(3, ':');
            let Some(file) = parts.next() else { continue };
            let Some(num_str) = parts.next() else { continue };
            let text = parts.next().unwrap_or("");
            if let Ok(line_number) = num_str.trim().parse::<u64>() {
                matches.push(GrepMatch {
                    path: file.trim_start_matches("./").to_string(),
                    line_number,
                    line_text: text.to_string(),
                });
                if matches.len() >= max_matches {
                    break;
                }
            }
        }
        Ok(matches)
    }

    async fn exec_command(
        &self,
        req: ExecCommandRequest,
        cancel: CancellationToken,
    ) -> Result<ShellRunResult, WorkspaceError> {
        self.ensure_connected().await?;
        let cwd = self.resolve_remote(&req.workdir);
        let cwd_q = posix_shell_quote(&cwd);
        let remote_cmd = format!("cd {cwd_q} && {}", req.command);
        let started = Instant::now();

        let result = tokio::select! {
            _ = cancel.cancelled() => {
                return Ok(ShellRunResult {
                    exit_code: -1,
                    killed_by_timeout: false,
                    cancelled: true,
                    duration_s: started.elapsed().as_secs_f64(),
                    total_chars: 0,
                    formatted_output: "[cancelled]".to_string(),
                });
            }
            res = tokio::time::timeout(
                std::time::Duration::from_secs(req.timeout_s.max(1)),
                self.ssh_manager.execute_command(&self.connection_id, &remote_cmd),
            ) => res,
        };

        let duration_s = started.elapsed().as_secs_f64();
        match result {
            Err(_) => Ok(ShellRunResult {
                exit_code: -1,
                killed_by_timeout: true,
                cancelled: false,
                duration_s,
                total_chars: 0,
                formatted_output: format!("[killed after {}s timeout]", req.timeout_s),
            }),
            Ok(Err(err)) => Err(WorkspaceError::Remote(err.to_string())),
            Ok(Ok((stdout, stderr, exit_code))) => {
                let mut combined = stdout;
                if !stderr.is_empty() {
                    if !combined.is_empty() && !combined.ends_with('\n') {
                        combined.push('\n');
                    }
                    combined.push_str(&stderr);
                }
                let total_chars = combined.chars().count();
                if let Some(ref out_path) = req.output_path {
                    if let Some(parent) = out_path.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    let _ = std::fs::write(out_path, &combined);
                }
                let truncated = truncate_middle(
                    &combined,
                    req.output_max_chars,
                    req.output_path.as_deref().and_then(|p| p.to_str()),
                );
                let footer = format!("[exit {exit_code}, {duration_s:.2}s]");
                let formatted_output = if truncated.is_empty() {
                    footer
                } else {
                    format!("{truncated}\n{footer}")
                };
                Ok(ShellRunResult {
                    exit_code,
                    killed_by_timeout: false,
                    cancelled: false,
                    duration_s,
                    total_chars,
                    formatted_output,
                })
            }
        }
    }
}

/// Resolved execution workspace for a `DaemonKernelManager` session.
pub(crate) struct ResolvedDaemonWorkspace {
    pub root: PathBuf,
    pub owner_workspace_id: Option<String>,
    pub is_subagent: bool,
    pub remote_connection_id: Option<String>,
    pub port: Arc<dyn WorkspacePort>,
}

impl ResolvedDaemonWorkspace {
    pub(crate) fn is_remote(&self) -> bool {
        self.remote_connection_id.is_some()
    }
}

/// Checks whether the live daemon runtime currently holds an authenticated, connected
/// `SSHConnectionManager` and `RemoteFileService` for `connection_id`.
pub(crate) async fn is_authenticated_ssh_connection(connection_id: &str) -> bool {
    let conn_id = connection_id.trim();
    if conn_id.is_empty() {
        return false;
    }
    let Some(state) = openbitfun_core::service::remote_ssh::get_remote_workspace_manager() else {
        return false;
    };
    let Some(ssh_manager) = state.get_ssh_manager().await else {
        return false;
    };
    if !ssh_manager.is_connected(conn_id).await {
        return false;
    }
    state.get_file_service().await.is_some()
}

/// Resolves an authenticated remote SSH `WorkspacePort`, or fails closed with
/// `NATIVE_SSH_UNBOUND` if the runtime has no live authenticated SSH connection.
pub(crate) async fn resolve_daemon_workspace_port(
    workspace_path: &Path,
    remote_connection_id: Option<&str>,
) -> Result<Arc<dyn WorkspacePort>, String> {
    let Some(conn_id) = remote_connection_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(Arc::new(LocalWorkspacePort::new(workspace_path)));
    };

    let remote_root = workspace_path.to_string_lossy().replace('\\', "/");
    if remote_root.trim().is_empty() {
        return Err(NATIVE_SSH_UNBOUND.into());
    }

    let state = openbitfun_core::service::remote_ssh::get_remote_workspace_manager()
        .ok_or_else(|| NATIVE_SSH_UNBOUND.to_string())?;
    let ssh_manager = state
        .get_ssh_manager()
        .await
        .ok_or_else(|| NATIVE_SSH_UNBOUND.to_string())?;
    if !ssh_manager.is_connected(conn_id).await {
        return Err(NATIVE_SSH_UNBOUND.into());
    }
    let remote_file_service = state
        .get_file_service()
        .await
        .ok_or_else(|| NATIVE_SSH_UNBOUND.to_string())?;

    Ok(Arc::new(DaemonRemoteSshWorkspacePort::new(
        conn_id,
        remote_root,
        ssh_manager,
        remote_file_service,
    )))
}

/// Admission guard for async native kernel RPCs:
/// - Local requests pass immediately.
/// - Remote SSH requests pass ONLY when an explicit `remoteConnectionId` is supplied AND
///   the live runtime already holds an authenticated, connected SSH transport for that ID.
/// - All other SSH-scoped requests (e.g. `remoteSshHost` without a connected `remoteConnectionId`)
///   fail closed with `NATIVE_SSH_UNBOUND`.
pub(crate) async fn require_native_execution_scope(req: &serde_json::Value) -> Result<(), String> {
    if !has_explicit_ssh_scope(req) {
        return Ok(());
    }
    let Some(conn_id) = value_str(req, &["remoteConnectionId", "remote_connection_id"]) else {
        return Err(NATIVE_SSH_UNBOUND.into());
    };
    if is_authenticated_ssh_connection(conn_id).await {
        Ok(())
    } else {
        Err(NATIVE_SSH_UNBOUND.into())
    }
}

#[cfg(test)]
mod unit_tests {
    use super::*;

    #[test]
    fn resolves_remote_posix_paths_cleanly() {
        assert_eq!(
            resolve_remote_posix_path("/home/dev/repo", Path::new(".")),
            "/home/dev/repo"
        );
        assert_eq!(
            resolve_remote_posix_path("/home/dev/repo", Path::new("src/main.rs")),
            "/home/dev/repo/src/main.rs"
        );
        assert_eq!(
            resolve_remote_posix_path("/home/dev/repo/", Path::new("./Cargo.toml")),
            "/home/dev/repo/Cargo.toml"
        );
        assert_eq!(
            resolve_remote_posix_path("/home/dev/repo", Path::new("/etc/hosts")),
            "/etc/hosts"
        );
        assert_eq!(
            resolve_remote_posix_path("/home/dev/repo", Path::new("sub\\dir\\file.txt")),
            "/home/dev/repo/sub/dir/file.txt"
        );
    }

    #[test]
    fn quotes_posix_shell_arguments_safely() {
        assert_eq!(posix_shell_quote("simple"), "'simple'");
        assert_eq!(posix_shell_quote("a'b"), "'a'\\''b'");
        assert_eq!(posix_shell_quote("/tmp/my repo"), "'/tmp/my repo'");
    }

    #[tokio::test]
    async fn resolve_remote_port_fails_closed_when_ssh_unconnected() {
        let err = resolve_daemon_workspace_port(Path::new("/remote/repo"), Some("conn-unconnected"))
            .await
            .err()
            .expect("unauthenticated remote connection must fail closed");
        assert_eq!(err, NATIVE_SSH_UNBOUND);
    }

    #[tokio::test]
    async fn require_native_execution_scope_fails_closed_for_host_only_or_unconnected() {
        let host_only = serde_json::json!({ "remoteSshHost": "build-node.internal" });
        assert_eq!(
            require_native_execution_scope(&host_only).await.unwrap_err(),
            NATIVE_SSH_UNBOUND
        );

        let unconnected = serde_json::json!({ "remoteConnectionId": "conn-missing" });
        assert_eq!(
            require_native_execution_scope(&unconnected)
                .await
                .unwrap_err(),
            NATIVE_SSH_UNBOUND
        );

        let local = serde_json::json!({ "workspacePath": "/tmp/local" });
        assert!(require_native_execution_scope(&local).await.is_ok());
    }
}

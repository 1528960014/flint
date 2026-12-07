//! Transparent Local + Remote SSH `WorkspacePort` for Flint Desktop.
//!
//! Local workspaces use `flint_kernel::LocalWorkspacePort`; remote SSH workspaces wrap Desktop's
//! `RemoteFileService` + `SSHConnectionManager` so every `flint-harness` tool (`Read`, `Edit`,
//! `Write`, `Delete`, `Ls`, `FileStats`, `Glob`, `Grep`, `ExecCommand`) works identically on
//! remote hosts without installing any remote agent binary.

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

pub struct RemoteSshWorkspacePort {
    connection_id: String,
    root: PathBuf,
    root_posix: String,
    ssh_manager: SSHConnectionManager,
    remote_file_service: RemoteFileService,
}

impl RemoteSshWorkspacePort {
    pub fn new(
        connection_id: impl Into<String>,
        remote_root: impl Into<String>,
        ssh_manager: SSHConnectionManager,
        remote_file_service: RemoteFileService,
    ) -> Self {
        let root_posix = remote_root.into().replace('\\', "/");
        let root = PathBuf::from(&root_posix);
        Self {
            connection_id: connection_id.into(),
            root,
            root_posix,
            ssh_manager,
            remote_file_service,
        }
    }

    fn resolve_remote(&self, path: &Path) -> String {
        let raw = path.to_string_lossy().replace('\\', "/");
        if raw.starts_with('/') {
            raw
        } else if raw.is_empty() || raw == "." {
            self.root_posix.clone()
        } else {
            let trimmed_root = self.root_posix.trim_end_matches('/');
            let trimmed_rel = raw.trim_start_matches("./");
            format!("{trimmed_root}/{trimmed_rel}")
        }
    }
}

fn posix_shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

#[async_trait]
impl WorkspacePort for RemoteSshWorkspacePort {
    fn root_path(&self) -> &Path {
        &self.root
    }

    fn is_remote(&self) -> bool {
        true
    }

    async fn read_file(&self, path: &Path) -> Result<Vec<u8>, WorkspaceError> {
        let target = self.resolve_remote(path);
        self.remote_file_service
            .read_file(&self.connection_id, &target)
            .await
            .map_err(|e| WorkspaceError::Remote(e.to_string()))
    }

    async fn write_file(&self, path: &Path, content: &[u8]) -> Result<(), WorkspaceError> {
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
        let target = self.resolve_remote(path);
        self.remote_file_service
            .remove_file(&self.connection_id, &target)
            .await
            .map_err(|e| WorkspaceError::Remote(e.to_string()))
    }

    async fn stat(&self, path: &Path) -> Result<WorkspaceStat, WorkspaceError> {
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

/// Build either a `LocalWorkspacePort` or a `RemoteSshWorkspacePort` for a session.
pub fn resolve_workspace_port(
    workspace_path: &str,
    remote_connection_id: Option<&str>,
    ssh_manager: Option<SSHConnectionManager>,
    remote_file_service: Option<RemoteFileService>,
) -> Result<Arc<dyn WorkspacePort>, String> {
    if let Some(conn_id) = remote_connection_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let ssh = ssh_manager.ok_or_else(|| {
            format!("SSH connection manager unavailable for remote workspace `{conn_id}`")
        })?;
        let rfs = remote_file_service.ok_or_else(|| {
            format!("Remote file service unavailable for remote workspace `{conn_id}`")
        })?;
        return Ok(Arc::new(RemoteSshWorkspacePort::new(
            conn_id,
            workspace_path,
            ssh,
            rfs,
        )));
    }
    Ok(Arc::new(LocalWorkspacePort::new(workspace_path)))
}

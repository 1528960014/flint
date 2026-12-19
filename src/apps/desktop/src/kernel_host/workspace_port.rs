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
use flint_kernel::config::BashPermissionPolicy;
use flint_kernel::ports::posix_search;
use flint_kernel::shell::ShellRunResult;
use flint_kernel::transcript::truncate_middle;
use flint_kernel::{
    ExecCommandRequest, GrepMatch, LocalWorkspacePort, WorkspaceDirEntry, WorkspaceError,
    WorkspacePort, WorkspaceStat,
};
use openbitfun_core::service::remote_ssh::{RemoteFileService, SSHConnectionManager};
use tokio_util::sync::CancellationToken;

#[async_trait]
trait SshCommandTransport: Send + Sync {
    async fn execute_command(
        &self,
        connection_id: &str,
        command: &str,
    ) -> Result<(String, String, i32), String>;
}

#[async_trait]
impl SshCommandTransport for SSHConnectionManager {
    async fn execute_command(
        &self,
        connection_id: &str,
        command: &str,
    ) -> Result<(String, String, i32), String> {
        SSHConnectionManager::execute_command(self, connection_id, command)
            .await
            .map_err(|e| e.to_string())
    }
}

pub struct RemoteSshWorkspacePort {
    connection_id: String,
    root: PathBuf,
    root_posix: String,
    ssh_transport: Arc<dyn SshCommandTransport>,
    remote_file_service: RemoteFileService,
}

impl RemoteSshWorkspacePort {
    pub fn new(
        connection_id: impl Into<String>,
        remote_root: impl Into<String>,
        ssh_manager: SSHConnectionManager,
        remote_file_service: RemoteFileService,
    ) -> Self {
        Self::with_transport(
            connection_id,
            remote_root,
            Arc::new(ssh_manager),
            remote_file_service,
        )
    }

    fn with_transport(
        connection_id: impl Into<String>,
        remote_root: impl Into<String>,
        ssh_transport: Arc<dyn SshCommandTransport>,
        remote_file_service: RemoteFileService,
    ) -> Self {
        let root_posix = remote_root.into().replace('\\', "/");
        let root = PathBuf::from(&root_posix);
        Self {
            connection_id: connection_id.into(),
            root,
            root_posix,
            ssh_transport,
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

fn search_output(
    operation: &str,
    base: &str,
    response: Result<(String, String, i32), impl std::fmt::Display>,
) -> Result<String, WorkspaceError> {
    let output = response.map_err(|e| WorkspaceError::Remote(e.to_string()))?;
    posix_search::checked_output(operation, base, output)
}

fn search_confined_output(
    base: &str,
    response: Result<(String, String, i32), impl std::fmt::Display>,
) -> Result<String, WorkspaceError> {
    let output = response.map_err(|e| WorkspaceError::Remote(e.to_string()))?;
    posix_search::checked_confined_output(base, output)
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

    async fn glob(
        &self,
        pattern: &str,
        subdir: Option<&Path>,
        max_results: usize,
    ) -> Result<Vec<String>, WorkspaceError> {
        let base = subdir
            .map(|s| self.resolve_remote(s))
            .unwrap_or_else(|| self.root_posix.clone());
        let cmd = posix_search::glob(&base, pattern, max_results)?;
        let response = self.ssh_transport.execute_command(&self.connection_id, &cmd).await;
        let stdout = search_output("glob", &base, response)?;
        Ok(stdout
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .take(max_results)
            .map(|file| posix_search::result_path(&self.root_posix, &base, file))
            .collect())
    }

    async fn glob_with_policy(
        &self,
        pattern: &str,
        subdir: Option<&Path>,
        max_results: usize,
        policy: BashPermissionPolicy,
        cancel: CancellationToken,
    ) -> Result<Vec<String>, WorkspaceError> {
        if cancel.is_cancelled() {
            return Err(WorkspaceError::Cancelled);
        }
        if policy != BashPermissionPolicy::AutoApprove {
            if let Some(path) = subdir {
                // Single remote command atomically verifies path confinement and searches.
                let (base, cmd) = posix_search::confined_glob(&self.root, path, pattern, max_results)?;
                let response = tokio::select! {
                    _ = cancel.cancelled() => return Err(WorkspaceError::Cancelled),
                    res = self.ssh_transport.execute_command(&self.connection_id, &cmd) => res,
                };
                let stdout = search_confined_output(&base, response)?;
                return Ok(stdout
                    .lines()
                    .map(str::trim)
                    .filter(|l| !l.is_empty())
                    .take(max_results)
                    .map(|file| posix_search::result_path(&self.root_posix, &base, file))
                    .collect());
            }
        }
        tokio::select! {
            _ = cancel.cancelled() => Err(WorkspaceError::Cancelled),
            res = self.glob(pattern, subdir, max_results) => res,
        }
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
        let cmd = posix_search::grep(&base, pattern, max_matches);
        let response = self.ssh_transport.execute_command(&self.connection_id, &cmd).await;
        let stdout = search_output("grep", &base, response)?;

        let mut matches = Vec::new();
        for line in stdout.lines() {
            let mut parts = line.splitn(3, ':');
            let Some(file) = parts.next() else { continue };
            let Some(num_str) = parts.next() else { continue };
            let text = parts.next().unwrap_or("");
            if let Ok(line_number) = num_str.trim().parse::<u64>() {
                matches.push(GrepMatch {
                    path: posix_search::result_path(&self.root_posix, &base, file),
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
                self.ssh_transport.execute_command(&self.connection_id, &remote_cmd),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ssh_search_only_accepts_clean_responses() {
        for op in ["glob", "grep"] {
            let decode = |out: &str, err: &str, code| {
                search_output(op, "/repo", Ok::<_, &str>((out.into(), err.into(), code)))
            };
            assert_eq!(decode("", "", 0).unwrap(), "");
            assert_eq!(decode("hit\n", "", 0).unwrap(), "hit\n");
            assert!(decode("", "", 1).is_err());
            for code in [0, 2] {
                let err = decode("partial", "Permission denied", code).unwrap_err();
                assert!(matches!(err, WorkspaceError::Remote(msg) if msg.contains("Permission denied")));
            }
            assert!(search_output(op, "/repo", Err("disconnected")).is_err());
        }
    }

    struct MockSshTransport {
        commands: std::sync::Mutex<Vec<String>>,
        handler: Box<dyn Fn(&str) -> Result<(String, String, i32), String> + Send + Sync>,
    }

    impl MockSshTransport {
        fn new(
            handler: impl Fn(&str) -> Result<(String, String, i32), String> + Send + Sync + 'static,
        ) -> Arc<Self> {
            Arc::new(Self {
                commands: std::sync::Mutex::new(Vec::new()),
                handler: Box::new(handler),
            })
        }

        fn call_count(&self) -> usize {
            self.commands.lock().unwrap().len()
        }
    }

    #[async_trait]
    impl SshCommandTransport for MockSshTransport {
        async fn execute_command(
            &self,
            _connection_id: &str,
            command: &str,
        ) -> Result<(String, String, i32), String> {
            self.commands.lock().unwrap().push(command.to_owned());
            (self.handler)(command)
        }
    }

    fn make_adapter(root: &str, transport: Arc<MockSshTransport>) -> RemoteSshWorkspacePort {
        RemoteSshWorkspacePort::with_transport(
            "conn-test",
            root,
            transport,
            RemoteFileService::new(Arc::new(tokio::sync::RwLock::new(None))),
        )
    }

    #[tokio::test]
    async fn real_desktop_ssh_adapter_distinguishes_empty_matches_from_errors() {
        let empty = MockSshTransport::new(|_| Ok((String::new(), String::new(), 0)));
        let port = make_adapter("/srv/repo", empty.clone());
        assert_eq!(port.glob("**/*.rs", None, 20).await.unwrap(), Vec::<String>::new());
        assert_eq!(
            port.glob_with_policy("**/*.rs", Some(Path::new("src")), 20, BashPermissionPolicy::Smart, CancellationToken::new())
                .await
                .unwrap(),
            Vec::<String>::new()
        );
        assert!(port.grep("needle", None, 20).await.unwrap().is_empty());
        assert_eq!(empty.call_count(), 3);

        let nonzero = MockSshTransport::new(|_| Ok((String::new(), String::new(), 1)));
        let port = make_adapter("/srv/repo", nonzero);
        assert!(matches!(port.glob("**/*.rs", None, 20).await, Err(WorkspaceError::Remote(_))));
        assert!(matches!(
            port.glob_with_policy("**/*.rs", Some(Path::new("src")), 20, BashPermissionPolicy::Smart, CancellationToken::new()).await,
            Err(WorkspaceError::Remote(_))
        ));
        assert!(matches!(port.grep("needle", None, 20).await, Err(WorkspaceError::Remote(_))));

        for code in [0, 2] {
            let dirty = MockSshTransport::new(move |_| {
                Ok(("./a.rs:1:hit\n".into(), "Permission denied".into(), code))
            });
            let port = make_adapter("/srv/repo", dirty);
            assert!(matches!(
                port.glob("**/*.rs", None, 20).await,
                Err(WorkspaceError::Remote(msg)) if msg.contains("Permission denied")
            ));
            assert!(matches!(
                port.glob_with_policy("**/*.rs", Some(Path::new("src")), 20, BashPermissionPolicy::Smart, CancellationToken::new()).await,
                Err(WorkspaceError::Remote(msg)) if msg.contains("Permission denied")
            ));
            assert!(matches!(
                port.grep("hit", None, 20).await,
                Err(WorkspaceError::Remote(msg)) if msg.contains("Permission denied")
            ));
        }

        let transport_err = MockSshTransport::new(|_| Err("channel closed".into()));
        let port = make_adapter("/srv/repo", transport_err);
        assert!(matches!(port.glob("**/*.rs", None, 20).await, Err(WorkspaceError::Remote(m)) if m.contains("channel closed")));
        assert!(matches!(port.grep("hit", None, 20).await, Err(WorkspaceError::Remote(m)) if m.contains("channel closed")));
    }

    #[tokio::test]
    async fn real_desktop_ssh_adapter_confined_glob_is_single_atomic_call() {
        let single_hit = MockSshTransport::new(|cmd| {
            assert!(cmd.contains("pwd -P"), "confined glob must verify physical path atomically");
            Ok(("./nested/lib.rs\n".into(), String::new(), 0))
        });
        let port = make_adapter("/srv/repo", single_hit.clone());
        let matches = port
            .glob_with_policy("**/*.rs", Some(Path::new("src")), 20, BashPermissionPolicy::Smart, CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(matches, vec!["src/nested/lib.rs"]);
        assert_eq!(single_hit.call_count(), 1, "confined glob must perform check+search in one SSH call");

        let denied = MockSshTransport::new(|_| {
            Ok((String::new(), String::new(), posix_search::CONFINED_DENIED_EXIT))
        });
        let port = make_adapter("/srv/repo", denied.clone());
        assert!(matches!(
            port.glob_with_policy("**/*.rs", Some(Path::new("link")), 20, BashPermissionPolicy::Smart, CancellationToken::new()).await,
            Err(WorkspaceError::InvalidPath(_))
        ));
        assert_eq!(denied.call_count(), 1);

        let cancel = CancellationToken::new();
        cancel.cancel();
        let never = MockSshTransport::new(|_| panic!("cancelled glob must not execute remote command"));
        let port = make_adapter("/srv/repo", never.clone());
        assert!(matches!(
            port.glob_with_policy("**/*.rs", Some(Path::new("src")), 20, BashPermissionPolicy::Smart, cancel).await,
            Err(WorkspaceError::Cancelled)
        ));
        assert_eq!(never.call_count(), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn real_desktop_ssh_adapter_confined_glob_runs_atomically_on_posix() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("repo");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(root.join("src/main.rs"), "fn main() {}\n").unwrap();
        std::fs::write(outside.join("secret.rs"), "secret\n").unwrap();
        symlink(&outside, root.join("link")).unwrap();

        let sh_runner = MockSshTransport::new(|cmd| {
            let output = std::process::Command::new("/bin/sh")
                .args(["-c", cmd])
                .output()
                .map_err(|e| e.to_string())?;
            Ok((
                String::from_utf8_lossy(&output.stdout).into_owned(),
                String::from_utf8_lossy(&output.stderr).into_owned(),
                output.status.code().unwrap_or(125),
            ))
        });
        let port = make_adapter(root.to_str().unwrap(), sh_runner.clone());

        let found = port
            .glob_with_policy("**/*.rs", Some(Path::new("src")), 10, BashPermissionPolicy::Smart, CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(found, vec!["src/main.rs"]);
        assert_eq!(sh_runner.call_count(), 1);

        let empty = port
            .glob_with_policy("**/*.nomatch", Some(Path::new("src")), 10, BashPermissionPolicy::Smart, CancellationToken::new())
            .await
            .unwrap();
        assert!(empty.is_empty());
        assert_eq!(sh_runner.call_count(), 2);

        let err = port
            .glob_with_policy("**/*.rs", Some(Path::new("link")), 10, BashPermissionPolicy::Smart, CancellationToken::new())
            .await
            .unwrap_err();
        assert!(matches!(err, WorkspaceError::InvalidPath(_)));
        assert_eq!(sh_runner.call_count(), 3);
    }
}

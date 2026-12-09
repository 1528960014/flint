//! Host Port abstractions that keep `flint-kernel` 100% decoupled from Tauri and `openbitfun-*`.
//!
//! Any host (Flint Desktop, standalone CLI, ACP server, or future Ember shell) implements these
//! 5 thin async traits to plug workspace I/O (local or remote SSH), interactive permission gates,
//! user questions, Git turn checkpoints, live model catalogs, and streaming UI event sinks directly
//! into the shared microkernel.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::config::{BashPermissionPolicy, ProviderKind};
use crate::providers::StreamEvent;
use crate::session_tree::{CheckpointBoundary, EntryId};
use crate::shell::{detect_shell, run_shell_command, ShellRunRequest, ShellRunResult};

// ---------------------------------------------------------------------------------------------
// 1. WorkspacePort (Local + Remote SSH transparent abstraction)
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStat {
    pub exists: bool,
    pub is_dir: bool,
    pub is_file: bool,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrepMatch {
    pub path: String,
    pub line_number: u64,
    pub line_text: String,
}

#[derive(Debug, Clone)]
pub struct ExecCommandRequest {
    pub command: String,
    pub workdir: PathBuf,
    pub timeout_s: u64,
    pub env: HashMap<String, String>,
    pub output_path: Option<PathBuf>,
    pub output_max_chars: usize,
    pub shell_override: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum WorkspaceError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid path: {0}")]
    InvalidPath(String),
    #[error("remote workspace error: {0}")]
    Remote(String),
    #[error("operation cancelled")]
    Cancelled,
}

#[async_trait]
pub trait WorkspacePort: Send + Sync {
    fn root_path(&self) -> &Path;
    fn is_remote(&self) -> bool {
        false
    }

    async fn read_file(&self, path: &Path) -> Result<Vec<u8>, WorkspaceError>;
    async fn write_file(&self, path: &Path, content: &[u8]) -> Result<(), WorkspaceError>;
    async fn remove_file(&self, path: &Path) -> Result<(), WorkspaceError>;
    async fn stat(&self, path: &Path) -> Result<WorkspaceStat, WorkspaceError>;
    async fn read_dir(&self, path: &Path) -> Result<Vec<WorkspaceDirEntry>, WorkspaceError>;
    async fn glob(&self, pattern: &str, max_results: usize) -> Result<Vec<String>, WorkspaceError>;
    async fn grep(
        &self,
        pattern: &str,
        subdir: Option<&Path>,
        max_matches: usize,
    ) -> Result<Vec<GrepMatch>, WorkspaceError>;
    async fn exec_command(
        &self,
        req: ExecCommandRequest,
        cancel: CancellationToken,
    ) -> Result<ShellRunResult, WorkspaceError>;
}

/// Built-in local filesystem + process-tree shell implementation of `WorkspacePort`.
pub struct LocalWorkspacePort {
    root: PathBuf,
}

impl LocalWorkspacePort {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    fn resolve(&self, path: &Path) -> PathBuf {
        if path.is_absolute() {
            path.to_path_buf()
        } else {
            self.root.join(path)
        }
    }
}

#[async_trait]
impl WorkspacePort for LocalWorkspacePort {
    fn root_path(&self) -> &Path {
        &self.root
    }

    async fn read_file(&self, path: &Path) -> Result<Vec<u8>, WorkspaceError> {
        let full = self.resolve(path);
        Ok(tokio::fs::read(full).await?)
    }

    async fn write_file(&self, path: &Path, content: &[u8]) -> Result<(), WorkspaceError> {
        let full = self.resolve(path);
        if let Some(parent) = full.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        tokio::fs::write(full, content).await?;
        Ok(())
    }

    async fn remove_file(&self, path: &Path) -> Result<(), WorkspaceError> {
        let full = self.resolve(path);
        tokio::fs::remove_file(full).await?;
        Ok(())
    }

    async fn stat(&self, path: &Path) -> Result<WorkspaceStat, WorkspaceError> {
        let full = self.resolve(path);
        match tokio::fs::metadata(&full).await {
            Ok(meta) => Ok(WorkspaceStat {
                exists: true,
                is_dir: meta.is_dir(),
                is_file: meta.is_file(),
                size_bytes: meta.len(),
            }),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(WorkspaceStat {
                exists: false,
                is_dir: false,
                is_file: false,
                size_bytes: 0,
            }),
            Err(err) => Err(WorkspaceError::Io(err)),
        }
    }

    async fn read_dir(&self, path: &Path) -> Result<Vec<WorkspaceDirEntry>, WorkspaceError> {
        let full = self.resolve(path);
        let mut rd = tokio::fs::read_dir(&full).await?;
        let mut entries = Vec::new();
        while let Some(ent) = rd.next_entry().await? {
            let meta = ent.metadata().await.ok();
            entries.push(WorkspaceDirEntry {
                name: ent.file_name().to_string_lossy().into_owned(),
                path: ent.path().to_string_lossy().into_owned(),
                is_dir: meta.as_ref().is_some_and(|m| m.is_dir()),
                size_bytes: meta.map_or(0, |m| m.len()),
            });
        }
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(entries)
    }

    async fn glob(&self, pattern: &str, max_results: usize) -> Result<Vec<String>, WorkspaceError> {
        let root = self.root.clone();
        let pattern = pattern.to_string();
        tokio::task::spawn_blocking(move || {
            let matcher = globset::Glob::new(&pattern)
                .map_err(|e| WorkspaceError::InvalidPath(e.to_string()))?
                .compile_matcher();
            let mut results = Vec::new();
            for entry in ignore::WalkBuilder::new(&root).hidden(false).build().flatten() {
                if !entry.file_type().is_some_and(|ft| ft.is_file()) {
                    continue;
                }
                let rel = entry.path().strip_prefix(&root).unwrap_or(entry.path());
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                if matcher.is_match(&rel_str) {
                    results.push(rel_str);
                    if results.len() >= max_results {
                        break;
                    }
                }
            }
            Ok(results)
        })
        .await
        .map_err(|e| WorkspaceError::Remote(e.to_string()))?
    }

    async fn grep(
        &self,
        pattern: &str,
        subdir: Option<&Path>,
        max_matches: usize,
    ) -> Result<Vec<GrepMatch>, WorkspaceError> {
        let root = self.root.clone();
        let base = subdir.map(|s| self.resolve(s)).unwrap_or_else(|| root.clone());
        let pattern = pattern.to_string();
        tokio::task::spawn_blocking(move || {
            use grep_regex::RegexMatcher;
            use grep_searcher::sinks::UTF8;
            use grep_searcher::Searcher;

            let matcher = RegexMatcher::new(&pattern)
                .map_err(|e| WorkspaceError::InvalidPath(e.to_string()))?;
            let mut matches = Vec::new();
            let mut searcher = Searcher::new();

            for entry in ignore::WalkBuilder::new(&base).hidden(false).build().flatten() {
                if !entry.file_type().is_some_and(|ft| ft.is_file()) {
                    continue;
                }
                let path = entry.path().to_path_buf();
                let rel = path
                    .strip_prefix(&root)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .replace('\\', "/");
                let _ = searcher.search_path(
                    &matcher,
                    &path,
                    UTF8(|line_num, line| {
                        if matches.len() < max_matches {
                            matches.push(GrepMatch {
                                path: rel.clone(),
                                line_number: line_num,
                                line_text: line.trim_end_matches(&['\r', '\n'][..]).to_string(),
                            });
                            Ok(matches.len() < max_matches)
                        } else {
                            Ok(false)
                        }
                    }),
                );
                if matches.len() >= max_matches {
                    break;
                }
            }
            Ok(matches)
        })
        .await
        .map_err(|e| WorkspaceError::Remote(e.to_string()))?
    }

    async fn exec_command(
        &self,
        req: ExecCommandRequest,
        cancel: CancellationToken,
    ) -> Result<ShellRunResult, WorkspaceError> {
        let shell = detect_shell(req.shell_override.as_deref());
        let workdir = self.resolve(&req.workdir);
        let outfile = req.output_path.unwrap_or_else(|| {
            std::env::temp_dir().join(format!(
                "flint-cmd-{}.txt",
                uuid::Uuid::new_v4().simple()
            ))
        });
        let run_req = ShellRunRequest {
            command: &req.command,
            workdir: &workdir,
            outfile: &outfile,
            timeout_s: req.timeout_s,
            max_output_chars: req.output_max_chars,
            shell: &shell,
            env: req.env,
            cancel,
        };
        Ok(run_shell_command(run_req).await?)
    }
}

// ---------------------------------------------------------------------------------------------
// 2. PermissionPort & UserInputPort
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PermissionIntent {
    ReadPath { path: String },
    WritePath { path: String },
    DeletePath { path: String },
    ExecShell { command: String, workdir: String },
    Network { target: String },
    Subagent { preset_id: String },
    Custom { action: String, detail: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApprovalDecision {
    Allow,
    Deny(String),
}

#[derive(Debug, Clone)]
pub struct PermissionRequest {
    pub call_id: String,
    pub tool_name: String,
    pub description: String,
    pub intents: Vec<PermissionIntent>,
    pub policy: BashPermissionPolicy,
}

#[async_trait]
pub trait PermissionPort: Send + Sync {
    async fn authorize(&self, req: PermissionRequest) -> ApprovalDecision;
}

#[derive(Default)]
pub struct AutoApprovePermissionPort;

#[async_trait]
impl PermissionPort for AutoApprovePermissionPort {
    async fn authorize(&self, _req: PermissionRequest) -> ApprovalDecision {
        ApprovalDecision::Allow
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserQuestionOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserQuestionItem {
    pub question: String,
    #[serde(default)]
    pub options: Vec<UserQuestionOption>,
    #[serde(default)]
    pub multi_select: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserQuestionRequest {
    pub call_id: String,
    pub questions: Vec<UserQuestionItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserQuestionResponse {
    pub answers: HashMap<String, Value>,
    pub cancelled: bool,
}

#[async_trait]
pub trait UserInputPort: Send + Sync {
    async fn ask_user(&self, req: UserQuestionRequest) -> Result<UserQuestionResponse, String>;
}

// ---------------------------------------------------------------------------------------------
// 3. CheckpointPort
// ---------------------------------------------------------------------------------------------

#[async_trait]
pub trait CheckpointPort: Send + Sync {
    async fn capture_boundary(
        &self,
        session_id: &str,
        turn_id: &str,
        turn_index: u64,
        boundary: CheckpointBoundary,
    ) -> Option<String>;

    async fn record_file_mutation(
        &self,
        _session_id: &str,
        _turn_id: &str,
        _path: &Path,
        _before_sha: Option<&str>,
        _after_sha: Option<&str>,
    ) {
    }
}

#[derive(Default)]
pub struct NoopCheckpointPort;

#[async_trait]
impl CheckpointPort for NoopCheckpointPort {
    async fn capture_boundary(
        &self,
        _session_id: &str,
        _turn_id: &str,
        _turn_index: u64,
        _boundary: CheckpointBoundary,
    ) -> Option<String> {
        None
    }
}

// ---------------------------------------------------------------------------------------------
// 4. ModelCatalogPort
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogEntry {
    pub id: String,
    pub name: String,
    pub provider_label: Option<String>,
    pub description: Option<String>,
    pub context_window: Option<u64>,
    pub supported_reasoning_efforts: Option<Vec<String>>,
}

#[derive(Debug, Clone)]
pub struct ResolvedModelConfig {
    pub id: String,
    pub model_name: String,
    pub provider: ProviderKind,
    pub api_base: String,
    pub request_url: Option<String>,
    pub api_key: Option<String>,
    pub custom_headers: HashMap<String, String>,
    pub skip_ssl_verify: bool,
    pub proxy_url: Option<String>,
    pub proxy_username: Option<String>,
    pub proxy_password: Option<String>,
    pub context_window: Option<u64>,
    pub max_output_tokens: Option<u32>,
    pub default_reasoning_effort: Option<String>,
    pub catalog_request: Option<crate::config::CatalogRequestPolicy>,
}

impl ResolvedModelConfig {
    /// Install one resolved route as a unit. A catalog policy owns model/static
    /// defaults; reasoning_effort then represents only a session override.
    pub fn apply_to(&self, cfg: &mut crate::config::KernelConfig) {
        cfg.model.clone_from(&self.model_name);
        cfg.provider = self.provider;
        cfg.api_base.clone_from(&self.api_base);
        cfg.request_url.clone_from(&self.request_url);
        cfg.api_key.clone_from(&self.api_key);
        cfg.custom_headers.clone_from(&self.custom_headers);
        cfg.skip_ssl_verify = self.skip_ssl_verify;
        cfg.proxy_url.clone_from(&self.proxy_url);
        cfg.proxy_username.clone_from(&self.proxy_username);
        cfg.proxy_password.clone_from(&self.proxy_password);
        cfg.context_window = self.context_window;
        cfg.max_output_tokens = self.max_output_tokens;
        cfg.catalog_request.clone_from(&self.catalog_request);
        cfg.reasoning_effort = if self.catalog_request.is_none() {
            self.default_reasoning_effort.clone()
        } else {
            None
        };
    }
}

#[async_trait]
pub trait ModelCatalogPort: Send + Sync + 'static {
    async fn list_models(&self) -> Vec<ModelCatalogEntry>;
    async fn default_model_id(&self) -> Option<String>;
    async fn resolve_model(&self, model_id: &str) -> Option<ResolvedModelConfig>;
}

// ---------------------------------------------------------------------------------------------
// 5. EventSinkPort & KernelEvent
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub enum KernelEvent {
    Log(String),
    TurnStarted {
        manual_compaction: bool,
        session_id: String,
        turn_id: String,
        turn_index: u64,
    },
    ModelRoundStarted {
        turn_id: String,
        round_index: u64,
        model: String,
        provider: ProviderKind,
    },
    Stream(StreamEvent),
    UsageUpdated {
        input_tokens: u64,
        cached_tokens: u64,
        output_tokens: u64,
        reasoning_tokens: u64,
        context_tokens: u64,
        context_window: Option<u64>,
        compression_threshold: Option<u64>,
        total_cost_usd: f64,
        cost_known: bool,
    },
    ToolStarted {
        call_id: String,
        tool_name: String,
        effective_tool_name: Option<String>,
        input: Value,
        description: String,
    },
    ToolProgress {
        call_id: String,
        tool_name: String,
        message: String,
        percentage: Option<f32>,
    },
    ToolStreamChunk {
        call_id: String,
        tool_name: String,
        data: Value,
    },
    ToolCompleted {
        call_id: String,
        tool_name: String,
        effective_tool_name: Option<String>,
        duration_ms: u64,
        result_text: String,
        structured_result: Option<Value>,
        output_path: Option<PathBuf>,
        blocked: bool,
        is_error: bool,
    },
    SteeringInjected {
        steering_id: String,
        text: String,
    },
    CompactionStarted {
        compression_id: String,
        context_window: u64,
        tokens_before: u64,
        reason: String,
    },
    CompactionProgress {
        stage: &'static str,
    },
    CompactionCompleted {
        summary: String,
        receipt: crate::session_tree::CompactionReceipt,
        count: usize,
        tokens_before: u64,
        tokens_after_est: u64,
    },
    CompactionFailed {
        error: String,
    },
    CacheBreak {
        round: u64,
        prev_cached_tokens: u64,
        curr_cached_tokens: u64,
        drop_tokens: u64,
        reason: String,
    },
    BranchSwitched {
        new_leaf_id: EntryId,
    },
    ModeSwitched {
        from_preset: String,
        to_preset: String,
    },
    Retry {
        reason: String,
        status: Option<u16>,
        wait_s: f64,
        attempt: u32,
        max_retries: Option<u32>,
        layer: String,
    },
    TurnCompleted {
        session_id: String,
        turn_id: String,
        status: String,
        summary: String,
    },
}

pub trait EventSinkPort: Send + Sync {
    fn emit(&self, event: KernelEvent);
}

#[derive(Default)]
pub struct NoopEventSink;

impl EventSinkPort for NoopEventSink {
    fn emit(&self, _event: KernelEvent) {}
}

/// Bundled host services injected into one `KernelSession`.
#[derive(Clone)]
pub struct HostPorts {
    pub workspace: Arc<dyn WorkspacePort>,
    pub permissions: Arc<dyn PermissionPort>,
    pub user_input: Option<Arc<dyn UserInputPort>>,
    pub checkpoints: Arc<dyn CheckpointPort>,
    pub events: Arc<dyn EventSinkPort>,
}

impl HostPorts {
    pub fn local_default(workdir: impl Into<PathBuf>) -> Self {
        Self {
            workspace: Arc::new(LocalWorkspacePort::new(workdir)),
            permissions: Arc::new(AutoApprovePermissionPort),
            user_input: None,
            checkpoints: Arc::new(NoopCheckpointPort),
            events: Arc::new(NoopEventSink),
        }
    }
}

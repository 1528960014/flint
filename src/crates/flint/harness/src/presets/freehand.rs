//! Canonical `freehand` Harness Preset — the Bitter Lesson minimalist profile.
//!
//! - Immutable short system prompt (`DEFAULT_SYSTEM_PROMPT`) for maximum prompt-cache hits,
//!   with a concise cache-preservation note on local workspaces and automatic kernel compaction
//!   fallback on remote (SSH) workspaces where host-local `transcript.json` is unreachable.
//! - Single universal `bash` tool (+ opt-in `read_files` when `config.batch_read_files == true`,
//!   enabled by default on Windows Desktop sessions for fast zero-fork batch reads).
//! - Opt-in `ProgressReminderExtension`, `TranscriptProjectionExtension` (local workspaces),
//!   and `ShellHooksExtension`.

use std::sync::Arc;

use async_trait::async_trait;

use flint_kernel::shell::detect_shell;
use flint_kernel::{KernelExtension, KernelSession, KernelTool, DEFAULT_SYSTEM_PROMPT};

use crate::extensions::{
    ProgressReminderExtension, ShellHooksExtension, TranscriptProjectionExtension,
};
use crate::preset::{HarnessPreset, HarnessPresetInfo};
use crate::tools::{BashTool, ReadFilesTool};

const FREEHAND_LOCAL_CACHE_NOTE: &str = "\n\nCache tip: Edit transcript.json sparingly (only when context is genuinely bloated) to preserve prompt cache hits; invalid edits are automatically rolled back.";

const FREEHAND_REMOTE_SYSTEM_PROMPT: &str = "\
You are a coding agent. You run inside a minimal framework: one loop that sends this conversation to you, executes the tools you call, and appends their results. Nothing else is decided for you. How you approach the task, how you use your context, and so on are all yours to manage. We do not restrict how you complete the task; your goal is to complete it as efficiently and accurately as possible, giving it your best effort.

{tools_line}

This session targets a remote workspace, so context compaction is managed automatically by the host kernel.

After each turn the framework appends one line with the turn number, the current context size, tokens and cost so far, and elapsed time. When the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.";

#[derive(Default)]
pub struct FreehandPreset;

impl FreehandPreset {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl HarnessPreset for FreehandPreset {
    fn info(&self) -> HarnessPresetInfo {
        HarnessPresetInfo {
            id: "freehand".to_string(),
            name: "Freehand".to_string(),
            description: "极简高自主模式：极短提示词配通用终端，把决策权充分交给模型并最大化缓存命中，适合偏爱自由发挥或深度探索的复杂任务。".to_string(),
            readonly: false,
            editable_transcript_projection: true,
        }
    }

    fn base_system_prompt(&self, session: &KernelSession) -> String {
        let tools_line = if session.config().batch_read_files {
            "Tools: bash, read_files (fast batch file reader)."
        } else {
            "Tool: bash."
        };

        if session.ports().workspace.is_remote() {
            return FREEHAND_REMOTE_SYSTEM_PROMPT.replace("{tools_line}", tools_line);
        }

        let transcript_path = session
            .session_dir()
            .join("transcript.json")
            .to_string_lossy()
            .into_owned();
        let image_part = session.config().provider.image_part_phrase();
        let mut prompt = DEFAULT_SYSTEM_PROMPT
            .replace("Tool: bash.", tools_line)
            .replace("{transcript_path}", &transcript_path)
            .replace("{image_part}", image_part);
        prompt.push_str(FREEHAND_LOCAL_CACHE_NOTE);
        prompt
    }

    fn build_tools(&self, session: &KernelSession) -> Vec<Arc<dyn KernelTool>> {
        let user = std::env::var("USERNAME")
            .or_else(|_| std::env::var("USER"))
            .unwrap_or_else(|_| "user".to_string());
        let shell = detect_shell(session.config().shell_executable.as_deref());
        let mut tools: Vec<Arc<dyn KernelTool>> =
            vec![Arc::new(BashTool::new(user, shell.label))];
        if session.config().batch_read_files {
            tools.push(Arc::new(ReadFilesTool::new()));
        }
        tools
    }

    fn build_extensions(&self, session: &KernelSession) -> Vec<Arc<dyn KernelExtension>> {
        let mut exts: Vec<Arc<dyn KernelExtension>> = vec![Arc::new(ProgressReminderExtension)];
        if !session.ports().workspace.is_remote() {
            exts.push(Arc::new(TranscriptProjectionExtension::new()));
        }
        let hooks = &session.config().hooks;
        if !hooks.on_session_start.is_empty()
            || !hooks.pre_bash.is_empty()
            || !hooks.post_bash.is_empty()
            || !hooks.post_turn.is_empty()
        {
            exts.push(Arc::new(ShellHooksExtension::new(
                hooks.clone(),
                session.config().workdir.clone(),
            )));
        }
        exts
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::preset::HarnessRegistry;
    use flint_kernel::shell::ShellRunResult;
    use flint_kernel::{
        ExecCommandRequest, GrepMatch, HostPorts, KernelConfig, WorkspaceDirEntry, WorkspaceError,
        WorkspacePort, WorkspaceStat,
    };
    use std::path::{Path, PathBuf};
    use tokio_util::sync::CancellationToken;

    struct DummyRemoteWorkspace(PathBuf);

    #[async_trait]
    impl WorkspacePort for DummyRemoteWorkspace {
        fn root_path(&self) -> &Path {
            &self.0
        }
        fn is_remote(&self) -> bool {
            true
        }
        async fn read_file(&self, _path: &Path) -> Result<Vec<u8>, WorkspaceError> {
            unimplemented!()
        }
        async fn write_file(&self, _path: &Path, _content: &[u8]) -> Result<(), WorkspaceError> {
            unimplemented!()
        }
        async fn remove_file(&self, _path: &Path) -> Result<(), WorkspaceError> {
            unimplemented!()
        }
        async fn stat(&self, _path: &Path) -> Result<WorkspaceStat, WorkspaceError> {
            unimplemented!()
        }
        async fn read_dir(&self, _path: &Path) -> Result<Vec<WorkspaceDirEntry>, WorkspaceError> {
            unimplemented!()
        }
        async fn glob(&self, _p: &str, _path: Option<&Path>, _m: usize) -> Result<Vec<String>, WorkspaceError> {
            unimplemented!()
        }
        async fn grep(
            &self,
            _p: &str,
            _path: Option<&Path>,
            _m: usize,
        ) -> Result<Vec<GrepMatch>, WorkspaceError> {
            unimplemented!()
        }
        async fn exec_command(
            &self,
            _req: ExecCommandRequest,
            _cancel: CancellationToken,
        ) -> Result<ShellRunResult, WorkspaceError> {
            unimplemented!()
        }
    }

    #[tokio::test]
    async fn remote_workspace_freehand_keeps_compaction_enabled_and_omits_local_transcript_path() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.path().to_path_buf();
        cfg.batch_read_files = true;
        let mut ports = HostPorts::local_default(dir.path());
        ports.workspace = Arc::new(DummyRemoteWorkspace(PathBuf::from("/remote/repo")));
        let mut session =
            KernelSession::open(dir.path().join("s"), "none", "", cfg, ports).unwrap();

        let reg = HarnessRegistry::with_builtins();
        reg.apply_to_session(&mut session, "freehand").await.unwrap();

        assert!(
            session.config().compaction.enabled,
            "remote Freehand session must keep kernel auto-compaction enabled"
        );
        let prompt = FreehandPreset::new().base_system_prompt(&session);
        assert!(!prompt.contains("transcript.json"));
        assert!(prompt.contains("remote workspace"));
        assert!(prompt.contains("read_files"));
        assert!(session.tools().get("bash").is_some());
        assert!(session.tools().get("read_files").is_some());
    }
}

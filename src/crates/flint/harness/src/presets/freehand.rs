//! Canonical `freehand` Harness Preset — the Bitter Lesson minimalist profile.
//!
//! - Immutable 7-line system prompt (`DEFAULT_SYSTEM_PROMPT`) for maximum prompt-cache hits
//! - Single universal `bash` tool (+ opt-in `read_files` when `config.batch_read_files == true`)
//! - Opt-in `ProgressReminderExtension` and `ShellHooksExtension`
//! - `editable_transcript_projection = true`

use std::sync::Arc;

use async_trait::async_trait;

use flint_kernel::shell::detect_shell;
use flint_kernel::{KernelExtension, KernelSession, KernelTool, DEFAULT_SYSTEM_PROMPT};

use crate::extensions::{
    ProgressReminderExtension, ShellHooksExtension, TranscriptProjectionExtension,
};
use crate::preset::{HarnessPreset, HarnessPresetInfo};
use crate::tools::{BashTool, ReadFilesTool};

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
            description: "Minimal high-autonomy Bitter Lesson harness: 7-line immutable prompt + universal bash tool.".to_string(),
            readonly: false,
            editable_transcript_projection: true,
        }
    }

    fn base_system_prompt(&self, session: &KernelSession) -> String {
        let transcript_path = session
            .session_dir()
            .join("transcript.json")
            .to_string_lossy()
            .into_owned();
        let image_part = session.config().provider.image_part_phrase();
        DEFAULT_SYSTEM_PROMPT
            .replace("{transcript_path}", &transcript_path)
            .replace("{image_part}", image_part)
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
        let mut exts: Vec<Arc<dyn KernelExtension>> = vec![
            Arc::new(ProgressReminderExtension),
            Arc::new(TranscriptProjectionExtension::new()),
        ];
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

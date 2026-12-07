//! Opt-in progress update addendum & silence reminder extension.

use async_trait::async_trait;

use flint_kernel::{ExtensionMountCtx, KernelExtension};

pub use super::progress_core::{
    ProgressReminder, MAX_REMINDERS, PROGRESS_PROMPT_ADDENDUM, PROGRESS_REMINDER,
    SILENT_RESPONSES, SILENT_SECONDS,
};

/// Appends the opt-in interactive progress communication guideline when enabled.
pub struct ProgressReminderExtension;

#[async_trait]
impl KernelExtension for ProgressReminderExtension {
    fn id(&self) -> &str {
        "flint-progress-reminder"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        if ctx.config.progress_updates {
            ctx.append_system_prompt(PROGRESS_PROMPT_ADDENDUM.trim());
        }
        Ok(())
    }
}

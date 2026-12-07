//! Subprocess shell lifecycle hooks (`on_session_start`, `pre_bash`, `post_bash`, `post_turn`)
//! adapted into `flint-kernel`'s `KernelExtension` pipeline.

use std::path::PathBuf;

use async_trait::async_trait;
use serde_json::{json, Map, Value};

use flint_kernel::hooks::{run_hooks, HookEvent};
use flint_kernel::{
    AfterTurnDecision, ExtensionMountCtx, HooksConfig, KernelExtension, ToolCallDecision,
    ToolOutput,
};

pub struct ShellHooksExtension {
    hooks: HooksConfig,
    workdir: PathBuf,
}

impl ShellHooksExtension {
    pub fn new(hooks: HooksConfig, workdir: PathBuf) -> Self {
        Self { hooks, workdir }
    }
}

#[async_trait]
impl KernelExtension for ShellHooksExtension {
    fn id(&self) -> &str {
        "flint-shell-hooks"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        let mut payload = Map::new();
        payload.insert("session_id".into(), json!(ctx.session_id));
        let _ = run_hooks(
            &self.hooks,
            HookEvent::OnSessionStart,
            payload,
            Some(&self.workdir),
            false,
        )
        .await;
        Ok(())
    }

    async fn before_tool_call(
        &self,
        tool_name: &str,
        call_id: &str,
        args: &Value,
    ) -> ToolCallDecision {
        if tool_name != "bash" {
            return ToolCallDecision::Allow;
        }
        let mut payload = Map::new();
        payload.insert("call_id".into(), json!(call_id));
        payload.insert("tool".into(), json!(tool_name));
        if let Some(cmd) = args.get("command") {
            payload.insert("command".into(), cmd.clone());
        }
        if let Some(reason) = run_hooks(
            &self.hooks,
            HookEvent::PreBash,
            payload,
            Some(&self.workdir),
            true,
        )
        .await
        {
            return ToolCallDecision::Deny(reason);
        }
        ToolCallDecision::Allow
    }

    async fn after_tool_call(
        &self,
        tool_name: &str,
        call_id: &str,
        args: &Value,
        output: &mut ToolOutput,
    ) {
        if tool_name != "bash" {
            return;
        }
        let mut payload = Map::new();
        payload.insert("call_id".into(), json!(call_id));
        payload.insert("tool".into(), json!(tool_name));
        if let Some(cmd) = args.get("command") {
            payload.insert("command".into(), cmd.clone());
        }
        payload.insert("is_error".into(), json!(output.is_error));
        let _ = run_hooks(
            &self.hooks,
            HookEvent::PostBash,
            payload,
            Some(&self.workdir),
            false,
        )
        .await;
    }

    async fn after_turn(
        &self,
        turn_id: &str,
        reply_text: &str,
        round_index: u64,
    ) -> AfterTurnDecision {
        let mut payload = Map::new();
        payload.insert("turn_id".into(), json!(turn_id));
        payload.insert("round".into(), json!(round_index));
        payload.insert("reply_chars".into(), json!(reply_text.chars().count()));
        let _ = run_hooks(
            &self.hooks,
            HookEvent::PostTurn,
            payload,
            Some(&self.workdir),
            false,
        )
        .await;
        AfterTurnDecision::Settle
    }
}

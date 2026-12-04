use super::*;

impl AgentExecutionTool {
    pub(super) fn background_subagent_started_assistant_message(
        agent_id: &str,
        bg_task_id: &str,
    ) -> String {
        format!(
            "Background subagent started successfully.\nagent_id: \"{}\"\nbg_task_id: \"{}\"\nContinue independent work, or use AgentWait with wait_for=\"next\" to suspend until a selected child finishes. Collect the full result with AgentWait; do not poll.",
            agent_id, bg_task_id
        )
    }
}

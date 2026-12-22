//! Per-child research round budget, retrieval circuit breaker, and browser allowlist.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use flint_kernel::providers::Provider;
use flint_kernel::{
    BeforeTurnInput, KernelExtension, KernelTool, PermissionIntent, ToolCallDecision, ToolCtx,
    ToolError, ToolExposure, ToolOutput, ToolRegistry, ToolUpdateSink, TransformContextInput,
};
use serde_json::Value;

pub(super) const DEFAULT_RESEARCH_MAX_TURNS: u64 = 14;
const WRAP_UP_ROUNDS: u64 = 2;
const FAILURE_LIMIT: u8 = 4;

pub(crate) fn is_managed_browser_server(server: &str) -> bool {
    matches!(server, "flint-slipwing" | "slipwing")
}

// Match the exact managed browser read name, not arbitrary MCP suffixes.
const BROWSER_READ_NAMES: &[&str] = &[
    "workflow_read_url",
    "mcp__flint-slipwing__workflow_read_url",
    "mcp__slipwing__workflow_read_url",
    "mcp_flint-slipwing_workflow_read_url",
    "mcp_slipwing_workflow_read_url",
];

pub(super) fn mounted_browser_reader(tools: &ToolRegistry) -> Option<Arc<dyn KernelTool>> {
    BROWSER_READ_NAMES.iter().find_map(|name| tools.get(name))
}

pub(crate) fn valid_browser_read_input(input: &Value) -> bool {
    input.as_object().is_some_and(|obj| obj.len() == 1)
        && input["url"]
            .as_str()
            .and_then(|raw| url::Url::parse(raw).ok())
            .is_some_and(|url| {
                // Only domain URLs are accepted here. The browser service remains
                // responsible for DNS and redirect policy.
                matches!(url.scheme(), "http" | "https")
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.domain().is_some_and(|host| {
                        let host = host.trim_end_matches('.');
                        host.contains('.')
                            && ![".localhost", ".local", ".internal", ".home.arpa"]
                                .iter()
                                .any(|suffix| host.ends_with(*suffix))
                    })
            })
}

const WRAP_UP_NOTE: &str = "Research wrap-up: retrieval is now closed. Return your compact Evidence Cards using only verified findings already in context. Cite sources and locators, note conflicting/missing evidence and other limitations, and label follow-up leads as unverified. Do not call tools; return the best supported partial answer if evidence is incomplete.";

#[derive(Default)]
struct ResearchProgress {
    wrap_up: bool,
    failures: HashMap<String, u8>,
}

#[derive(Default)]
pub(super) struct ResearchChildExtension(Mutex<ResearchProgress>);

#[async_trait]
impl KernelExtension for ResearchChildExtension {
    fn id(&self) -> &str {
        "flint-research-child"
    }

    async fn before_turn(&self, input: &mut BeforeTurnInput) {
        *self.0.lock().unwrap() = ResearchProgress::default();
        input.prepended_notes.push("The last two model rounds are reserved for evidence and limitations, with no new retrieval. If a tool repeatedly fails, stop retrying it and use another source or report the gap.".into());
    }

    async fn transform_context(&self, ctx: &mut TransformContextInput<'_>) {
        let max = ctx.config.max_turns.unwrap_or(DEFAULT_RESEARCH_MAX_TURNS);
        let wrap_up = ctx.round_index > max.saturating_sub(WRAP_UP_ROUNDS);
        self.0.lock().unwrap().wrap_up = wrap_up;
        if wrap_up {
            Provider::new(ctx.provider).append_note(
                ctx.wire_items,
                &ctx.config.model,
                WRAP_UP_NOTE,
            );
        }
    }

    async fn before_tool_call(&self, name: &str, _: &str, _: &Value) -> ToolCallDecision {
        let state = self.0.lock().unwrap();
        if state.wrap_up {
            ToolCallDecision::Deny(WRAP_UP_NOTE.into())
        } else if state
            .failures
            .get(name)
            .is_some_and(|n| *n >= FAILURE_LIMIT)
        {
            ToolCallDecision::Deny(circuit_open_note(name))
        } else {
            ToolCallDecision::Allow
        }
    }

    async fn after_tool_call(&self, name: &str, _: &str, _: &Value, output: &mut ToolOutput) {
        let failed = output.is_error
            || output.structured_result.as_ref().is_some_and(|value| {
                value["needs_browser"].as_bool() == Some(true)
                    || value["needsBrowser"].as_bool() == Some(true)
            });
        let mut state = self.0.lock().unwrap();
        let streak = state.failures.entry(name.into()).or_default();
        if *streak >= FAILURE_LIMIT {
            // Calls already in flight may still finish; an open circuit stays open.
            return;
        }
        *streak = if failed { *streak + 1 } else { 0 };
        if *streak == FAILURE_LIMIT {
            output.content_for_llm.push_str("\n\n");
            output.content_for_llm.push_str(&circuit_open_note(name));
        }
    }
}

fn circuit_open_note(name: &str) -> String {
    format!("Research circuit open: `{name}` failed {FAILURE_LIMIT} consecutive calls. Use another allowed retrieval tool or report the evidence gap; do not retry this tool.")
}

/// Cancellation at the child boundary also covers host/MCP implementations which
/// do not check the token internally. A dropped request may still be winding down
/// on the host, but cannot delay the child turn's settlement.
pub(super) struct ResearchRetrievalTool(pub Arc<dyn KernelTool>);

#[async_trait]
impl KernelTool for ResearchRetrievalTool {
    fn name(&self) -> &str {
        self.0.name()
    }

    fn description(&self) -> String {
        self.0.description()
    }

    fn input_schema(&self) -> Value {
        self.0.input_schema()
    }

    fn exposure(&self) -> ToolExposure {
        if BROWSER_READ_NAMES.contains(&self.name()) {
            // No synthetic discovery calls are needed in the isolated child.
            ToolExposure::Eager
        } else {
            self.0.exposure()
        }
    }

    fn concurrency_safe(&self, input: &Value) -> bool {
        self.0.concurrency_safe(input)
    }

    fn permission_intents(&self, input: &Value, ctx: &ToolCtx) -> Vec<PermissionIntent> {
        self.0.permission_intents(input, ctx)
    }

    fn display_description(&self, input: &Value) -> String {
        self.0.display_description(input)
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let browser_read = BROWSER_READ_NAMES.contains(&self.name());
        if browser_read && !valid_browser_read_input(&input) {
            return Err(ToolError::InvalidInput(
                "workflow_read_url requires only an HTTP(S) domain URL, without credentials".into(),
            ));
        }
        // Do not retry through the kernel's generic retry loop: the research
        // circuit counts each model-issued retrieval once, and tools may own retries.
        let mut output = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => return Err(ToolError::Cancelled),
            result = self.0.execute(input, ctx, on_update) => result?,
        };
        if browser_read {
            output.is_error |= output.structured_result.as_ref().is_some_and(|value| {
                value["isError"].as_bool() == Some(true)
                    || value["is_error"].as_bool() == Some(true)
            });
        }
        Ok(output)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flint_kernel::{KernelConfig, ProviderKind};
    use serde_json::json;

    #[test]
    fn browser_allowlist_requires_the_exact_reader_name_and_safe_argument_shape() {
        struct BrowserTool(&'static str);

        #[async_trait]
        impl KernelTool for BrowserTool {
            fn name(&self) -> &str {
                self.0
            }
            fn description(&self) -> String {
                String::new()
            }
            fn input_schema(&self) -> Value {
                json!({})
            }
            fn exposure(&self) -> ToolExposure {
                ToolExposure::Deferred
            }
            async fn execute(
                &self,
                _: Value,
                _: &ToolCtx,
                _: ToolUpdateSink,
            ) -> Result<ToolOutput, ToolError> {
                unreachable!()
            }
        }

        let registry = ToolRegistry::new();
        let scope = flint_kernel::ScopeId::new();
        registry.register(scope, Arc::new(BrowserTool("mcp_other_workflow_read_url")));
        registry.register(scope, Arc::new(BrowserTool("mcp_slipwing_workflow_run")));
        assert!(mounted_browser_reader(&registry).is_none());
        registry.register(
            scope,
            Arc::new(BrowserTool("mcp_slipwing_workflow_read_url")),
        );
        let reader = ResearchRetrievalTool(mounted_browser_reader(&registry).unwrap());
        assert_eq!(reader.name(), "mcp_slipwing_workflow_read_url");
        assert_eq!(reader.exposure(), ToolExposure::Eager);
        for url in [
            "file:///paper.pdf",
            "http://127.0.0.1",
            "http://a.localhost",
            "https://user@example.org",
        ] {
            assert!(!valid_browser_read_input(&json!({"url": url})));
        }
        assert!(!valid_browser_read_input(
            &json!({"url": "https://example.org", "script": "x"})
        ));
        assert!(valid_browser_read_input(
            &json!({"url": "https://example.org/paper"})
        ));
    }

    #[tokio::test]
    async fn research_final_two_rounds_block_retrieval_and_prompt_wrap_up() {
        let guard = ResearchChildExtension::default();
        let config = KernelConfig {
            max_turns: Some(14),
            model: "test".into(),
            ..Default::default()
        };
        for round in [12, 13, 14] {
            let mut items = Vec::new();
            guard
                .transform_context(&mut TransformContextInput {
                    session_id: "child",
                    turn_id: "turn",
                    round_index: round,
                    provider: ProviderKind::OpenAiChat,
                    config: &config,
                    wire_items: &mut items,
                })
                .await;
            assert_eq!(
                serde_json::to_string(&items)
                    .unwrap()
                    .contains("limitations"),
                round >= 13
            );
            assert_eq!(
                matches!(
                    guard
                        .before_tool_call("WebSearch", "call", &Value::Null)
                        .await,
                    ToolCallDecision::Deny(_)
                ),
                round >= 13
            );
        }
    }

    #[tokio::test]
    async fn research_circuit_trips_on_four_failures_per_tool_and_success_resets_streak() {
        let guard = ResearchChildExtension::default();
        async fn denied(guard: &ResearchChildExtension, tool: &str) -> bool {
            matches!(
                guard.before_tool_call(tool, "call", &Value::Null).await,
                ToolCallDecision::Deny(_)
            )
        }
        for _ in 0..3 {
            guard
                .after_tool_call(
                    "WebFetch",
                    "call",
                    &Value::Null,
                    &mut ToolOutput::error("failed"),
                )
                .await;
        }
        assert!(!denied(&guard, "WebFetch").await);
        guard
            .after_tool_call(
                "WebFetch",
                "call",
                &Value::Null,
                &mut ToolOutput::text("success"),
            )
            .await;
        for attempt in 1..=4 {
            let mut browser_needed = ToolOutput {
                structured_result: Some(json!({"needs_browser": true})),
                ..Default::default()
            };
            guard
                .after_tool_call("WebFetch", "call", &Value::Null, &mut browser_needed)
                .await;
            guard
                .after_tool_call(
                    "WebSearch",
                    "call",
                    &Value::Null,
                    &mut ToolOutput::text("success"),
                )
                .await;
            assert_eq!(denied(&guard, "WebFetch").await, attempt == 4);
            assert_eq!(
                browser_needed.content_for_llm.contains("circuit open"),
                attempt == 4
            );
            assert!(!denied(&guard, "WebSearch").await);
        }
    }
}

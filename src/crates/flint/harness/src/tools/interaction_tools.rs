//! Interactive user-input & structured task-list tools (`AskUserQuestion`, `TodoWrite`).

use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use flint_kernel::{
    KernelTool, ToolCtx, ToolError, ToolOutput, ToolUpdateSink, UserQuestionItem,
    UserQuestionOption, UserQuestionRequest,
};

// ---------------------------------------------------------------------------------------------
// AskUserQuestion
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
pub struct AskUserQuestionTool;

#[async_trait]
impl KernelTool for AskUserQuestionTool {
    fn name(&self) -> &str {
        "AskUserQuestion"
    }

    fn description(&self) -> String {
        "Ask the user one or more structured questions (with optional choices) and wait for their reply.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "questions": {
                    "type": "array",
                    "minItems": 1,
                    "items": {
                        "type": "object",
                        "properties": {
                            "question": { "type": "string" },
                            "multi_select": { "type": "boolean" },
                            "options": {
                                "type": "array",
                                "items": {
                                    "type": "object",
                                    "properties": {
                                        "label": { "type": "string" },
                                        "description": { "type": "string" }
                                    },
                                    "required": ["label"]
                                }
                            }
                        },
                        "required": ["question"]
                    }
                }
            },
            "required": ["questions"],
            "additionalProperties": false
        })
    }

    fn display_description(&self, _input: &Value) -> String {
        "Ask user for clarification".into()
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let Some(port) = &ctx.ports.user_input else {
            return Ok(ToolOutput::error(
                "Interactive user questions are unavailable in this headless session; ask directly in your reply.",
            ));
        };

        let raw_qs = input
            .get("questions")
            .and_then(Value::as_array)
            .filter(|arr| !arr.is_empty())
            .ok_or_else(|| ToolError::InvalidInput("AskUserQuestion requires non-empty `questions`".into()))?;

        let mut questions = Vec::with_capacity(raw_qs.len());
        for q in raw_qs {
            let text = q
                .get("question")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| ToolError::InvalidInput("each question must have non-empty `question`".into()))?;
            let multi_select = q
                .get("multi_select")
                .or_else(|| q.get("multiSelect"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let options = q
                .get("options")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|o| {
                            let label = o.get("label").and_then(Value::as_str)?.trim().to_string();
                            if label.is_empty() {
                                return None;
                            }
                            Some(UserQuestionOption {
                                label,
                                description: o
                                    .get("description")
                                    .and_then(Value::as_str)
                                    .map(ToString::to_string),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            questions.push(UserQuestionItem {
                question: text.to_string(),
                options,
                multi_select,
            });
        }

        let resp = port
            .ask_user(UserQuestionRequest {
                call_id: ctx.call_id.clone(),
                questions,
            })
            .await
            .map_err(ToolError::Execution)?;

        if resp.cancelled {
            return Ok(ToolOutput::error("User cancelled the question prompt."));
        }

        let payload = serde_json::to_value(&resp).unwrap_or_else(|_| json!({}));
        Ok(ToolOutput {
            content_for_llm: serde_json::to_string_pretty(&resp.answers).unwrap_or_default(),
            structured_result: Some(payload),
            ..Default::default()
        })
    }
}

// ---------------------------------------------------------------------------------------------
// TodoWrite + shared TodoListState (inspectable by VerifyLoop in Phase 3)
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TodoStatus {
    Pending,
    InProgress,
    Completed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoItem {
    pub id: String,
    pub content: String,
    pub status: TodoStatus,
}

#[derive(Clone, Default)]
pub struct TodoListState {
    items: Arc<RwLock<Vec<TodoItem>>>,
}

impl TodoListState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn replace(&self, next: Vec<TodoItem>) {
        if let Ok(mut guard) = self.items.write() {
            *guard = next;
        }
    }

    pub fn snapshot(&self) -> Vec<TodoItem> {
        self.items
            .read()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn unfinished_count(&self) -> usize {
        self.snapshot()
            .into_iter()
            .filter(|i| matches!(i.status, TodoStatus::Pending | TodoStatus::InProgress))
            .count()
    }
}

pub struct TodoWriteTool {
    state: TodoListState,
}

impl TodoWriteTool {
    pub fn new(state: TodoListState) -> Self {
        Self { state }
    }
}

#[async_trait]
impl KernelTool for TodoWriteTool {
    fn name(&self) -> &str {
        "TodoWrite"
    }

    fn description(&self) -> String {
        "Update the structured task checklist for the current session. Always supply the full ordered `todos` array.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "todos": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "id": { "type": "string" },
                            "content": { "type": "string" },
                            "status": { "type": "string", "enum": ["pending", "in_progress", "completed", "cancelled"] }
                        },
                        "required": ["id", "content", "status"]
                    }
                }
            },
            "required": ["todos"],
            "additionalProperties": false
        })
    }

    fn display_description(&self, _input: &Value) -> String {
        "Update task checklist".into()
    }

    async fn execute(
        &self,
        input: Value,
        _ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let raw = input
            .get("todos")
            .cloned()
            .ok_or_else(|| ToolError::InvalidInput("TodoWrite requires `todos` array".into()))?;
        let raw = match raw {
            Value::String(text) if text.trim().starts_with('[') => {
                serde_json::from_str::<Value>(text.trim()).map_err(|e| {
                    ToolError::InvalidInput(format!(
                        "invalid `todos`: failed to parse JSON array string: {e}"
                    ))
                })?
            }
            other => other,
        };
        let items: Vec<TodoItem> = serde_json::from_value(raw)
            .map_err(|e| ToolError::InvalidInput(format!("invalid `todos`: {e}")))?;

        let done = items
            .iter()
            .filter(|i| i.status == TodoStatus::Completed)
            .count();
        let total = items.len();
        self.state.replace(items.clone());

        Ok(ToolOutput {
            content_for_llm: format!("Updated todo list ({done}/{total} completed)."),
            structured_result: Some(json!({
                "success": true,
                "todos": items,
                "completed": done,
                "total": total,
            })),
            ..Default::default()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flint_kernel::{HostPorts, KernelConfig};
    use tokio_util::sync::CancellationToken;

    #[tokio::test]
    async fn todo_write_structured_result_marks_success_true() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.path().to_path_buf();
        let ctx = ToolCtx {
            session_id: "sess-todo-test".into(),
            session_dir: dir.path().join("sess"),
            turn_id: "turn-1".into(),
            call_id: "call-1".into(),
            config: Arc::new(cfg),
            ports: HostPorts::local_default(dir.path()),
            cancel: CancellationToken::new(),
        };

        let state = TodoListState::new();
        let tool = TodoWriteTool::new(state.clone());
        let out = tool
            .execute(
                json!({
                    "todos": [
                        { "id": "1", "content": "Ship fix", "status": "completed" },
                        { "id": "2", "content": "Add test", "status": "in_progress" }
                    ]
                }),
                &ctx,
                flint_kernel::noop_update_sink(),
            )
            .await
            .unwrap();

        let structured = out.structured_result.expect("structured_result");
        assert_eq!(structured["success"], true);
        assert_eq!(structured["completed"], 1);
        assert_eq!(structured["total"], 2);
        assert_eq!(structured["todos"].as_array().unwrap().len(), 2);
        assert_eq!(state.unfinished_count(), 1);
    }

    #[tokio::test]
    async fn todo_write_accepts_stringified_json_array() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.path().to_path_buf();
        let ctx = ToolCtx {
            session_id: "sess-todo-str".into(),
            session_dir: dir.path().join("sess"),
            turn_id: "turn-1".into(),
            call_id: "call-1".into(),
            config: Arc::new(cfg),
            ports: HostPorts::local_default(dir.path()),
            cancel: CancellationToken::new(),
        };
        let state = TodoListState::new();
        let tool = TodoWriteTool::new(state.clone());
        let out = tool
            .execute(
                json!({
                    "todos": r#"[{"id":"1","content":"Parse stringified array","status":"completed"}]"#
                }),
                &ctx,
                flint_kernel::noop_update_sink(),
            )
            .await
            .unwrap();
        assert_eq!(out.structured_result.unwrap()["completed"], 1);
        assert_eq!(state.unfinished_count(), 0);
    }
}

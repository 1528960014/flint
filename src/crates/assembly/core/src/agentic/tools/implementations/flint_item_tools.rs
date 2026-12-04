//! Native agent projection of the shared Flint Items store and Memory 2.0 engine.

use crate::agentic::tools::framework::{PermissionIntent, Tool, ToolResult, ToolUseContext};
use crate::flint_items::{
    AddItemLink, CloseItem, CreateItem, ItemActor, ItemKey, ItemQuestion, ItemStatus, ItemStore,
    UpdateItem,
};
#[cfg(feature = "flint-memory2")]
use crate::flint_mcp_orchestration::{
    Memory2McpBackend, MemoryBackend, MemoryForgetRequest, MemoryRememberRequest,
    MemorySearchRequest,
};
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;

pub(crate) struct FlintItemTool(&'static str);

impl FlintItemTool {
    pub(crate) fn new(name: &'static str) -> Self {
        Self(name)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Target {
    #[serde(alias = "number", alias = "itemId", alias = "item_id", alias = "id")]
    item: ItemKey,
}

#[derive(Deserialize)]
struct Mutation<T> {
    #[serde(flatten)]
    target: Target,
    #[serde(flatten)]
    input: T,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FlexibleCreateItem {
    title: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default, alias = "done_means")]
    done_means: Option<String>,
    #[serde(default)]
    status: Option<ItemStatus>,
    #[serde(default, alias = "waiting_note")]
    waiting_note: Option<String>,
    #[serde(default)]
    questions: Option<Vec<ItemQuestion>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FlexibleUpdateItem {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default, alias = "done_means")]
    done_means: Option<String>,
    #[serde(default)]
    status: Option<ItemStatus>,
    #[serde(default, alias = "waiting_note")]
    waiting_note: Option<String>,
    #[serde(default)]
    questions: Option<Vec<ItemQuestion>>,
    #[serde(default, alias = "expected_version")]
    expected_version: Option<i64>,
}

fn invoke(
    name: &str,
    input: Value,
    workspace_path: Option<String>,
    session_id: Option<String>,
) -> anyhow::Result<Value> {
    match name {
        "memory_search" | "memory_remember" | "memory_forget" => {
            return invoke_memory(name, input, workspace_path, session_id);
        }
        _ => {}
    }

    let store = ItemStore::product()?;
    let author = ItemActor::agent(session_id.as_deref());
    Ok(match name {
        "item_create" | "item_add" => {
            let parsed: FlexibleCreateItem = serde_json::from_value(input)?;
            let create = CreateItem {
                title: parsed.title,
                description: parsed.description.unwrap_or_default(),
                done_means: parsed.done_means.unwrap_or_default(),
                workspace_path,
                session_id: session_id.clone(),
                ..Default::default()
            };
            let mut detail = store.create(create, author)?;
            let needs_followup = parsed.status.is_some()
                || parsed.waiting_note.is_some()
                || parsed.questions.is_some();
            if needs_followup {
                detail = store.update(
                    &ItemKey::Id(detail.item.id.clone()),
                    UpdateItem {
                        status: parsed.status,
                        waiting_note: parsed.waiting_note,
                        questions: parsed.questions,
                        expected_version: Some(detail.item.version),
                        ..Default::default()
                    },
                    author,
                )?;
            }
            serde_json::to_value(detail)?
        }
        "item_list" => {
            let all = input.get("all").and_then(Value::as_bool).unwrap_or(false);
            let status_filter = input
                .get("status")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let mut items = store.list(all)?;
            if let Some(status) = status_filter {
                items.retain(|item| item.status.to_string() == status);
            }
            serde_json::to_value(items)?
        }
        "item_show" => {
            let target: Target = serde_json::from_value(input)?;
            serde_json::to_value(store.get(&target.item)?)?
        }
        "item_update" | "item_set" => {
            let request: Mutation<FlexibleUpdateItem> = serde_json::from_value(input)?;
            let patch = UpdateItem {
                title: request.input.title,
                description: request.input.description,
                done_means: request.input.done_means,
                status: request.input.status,
                waiting_note: request.input.waiting_note,
                questions: request.input.questions,
                expected_version: request.input.expected_version,
                ..Default::default()
            };
            serde_json::to_value(store.update(&request.target.item, patch, author)?)?
        }
        "item_comment" => {
            #[derive(Deserialize)]
            struct Comment {
                #[serde(alias = "body")]
                text: String,
            }
            let request: Mutation<Comment> = serde_json::from_value(input)?;
            serde_json::to_value(store.comment(
                &request.target.item,
                author,
                &request.input.text,
                None,
                None,
                &[],
            )?)?
        }
        "item_link" => {
            let request: Mutation<AddItemLink> = serde_json::from_value(input)?;
            serde_json::to_value(store.link(&request.target.item, author, request.input)?)?
        }
        "item_done" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct DoneInput {
                #[serde(default, alias = "note")]
                reason: Option<String>,
                #[serde(default, alias = "expected_version")]
                expected_version: Option<i64>,
            }
            let request: Mutation<DoneInput> = serde_json::from_value(input)?;
            serde_json::to_value(store.close(
                &request.target.item,
                CloseItem {
                    status: ItemStatus::Done,
                    expected_version: request.input.expected_version,
                    reason: request.input.reason,
                },
                author,
            )?)?
        }
        "item_cancel" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct CancelInput {
                #[serde(default, alias = "note")]
                reason: Option<String>,
                #[serde(default, alias = "expected_version")]
                expected_version: Option<i64>,
            }
            let request: Mutation<CancelInput> = serde_json::from_value(input)?;
            anyhow::ensure!(
                request
                    .input
                    .reason
                    .as_deref()
                    .is_some_and(|reason| !reason.trim().is_empty()),
                "reason cannot be empty"
            );
            serde_json::to_value(store.close(
                &request.target.item,
                CloseItem {
                    status: ItemStatus::Cancelled,
                    expected_version: request.input.expected_version,
                    reason: request.input.reason,
                },
                author,
            )?)?
        }
        "item_close" => {
            let request: Mutation<CloseItem> = serde_json::from_value(input)?;
            if request.input.status == ItemStatus::Cancelled {
                anyhow::ensure!(
                    request
                        .input
                        .reason
                        .as_deref()
                        .is_some_and(|reason| !reason.trim().is_empty()),
                    "reason cannot be empty"
                );
            }
            serde_json::to_value(store.close(&request.target.item, request.input, author)?)?
        }
        _ => unreachable!("Materializer only constructs named Flint tools"),
    })
}

#[cfg(feature = "flint-memory2")]
fn invoke_memory(
    name: &str,
    input: Value,
    workspace_path: Option<String>,
    session_id: Option<String>,
) -> anyhow::Result<Value> {
    let backend = Memory2McpBackend::from_host_context(
        workspace_path.map(PathBuf::from),
        None,
        session_id,
    );
    match name {
        "memory_search" => {
            let request: MemorySearchRequest = serde_json::from_value(input)?;
            let records = backend
                .memory_search(request)
                .map_err(|error| anyhow::anyhow!(error.message))?;
            Ok(serde_json::to_value(records)?)
        }
        "memory_remember" => {
            let request: MemoryRememberRequest = serde_json::from_value(input)?;
            let record = backend
                .memory_remember(request)
                .map_err(|error| anyhow::anyhow!(error.message))?;
            Ok(serde_json::to_value(record)?)
        }
        "memory_forget" => {
            let request: MemoryForgetRequest = serde_json::from_value(input)?;
            let forgotten = backend
                .memory_forget(request)
                .map_err(|error| anyhow::anyhow!(error.message))?;
            Ok(json!({ "forgotten": forgotten }))
        }
        _ => unreachable!("invoke_memory called for non-memory tool"),
    }
}

#[cfg(not(feature = "flint-memory2"))]
fn invoke_memory(
    _name: &str,
    _input: Value,
    _workspace_path: Option<String>,
    _session_id: Option<String>,
) -> anyhow::Result<Value> {
    anyhow::bail!("Flint Memory 2.0 is not enabled in this build")
}

#[async_trait]
impl Tool for FlintItemTool {
    fn name(&self) -> &str {
        self.0
    }

    async fn description(&self) -> OpenBitFunResult<String> {
        Ok(self.short_description())
    }

    fn short_description(&self) -> String {
        match self.0 {
            "item_add" | "item_create" => "Create a persistent Flint Item (事项) with title, optional description, doneMeans, initial status, waitingNote, and needs_you questions.",
            "item_list" => "List persistent Flint Items (事项). Set all=true to include done and cancelled items, or filter by status.",
            "item_show" => "Read a Flint Item by number or ID, including links, questions, and event history.",
            "item_set" | "item_update" => "Update a Flint Item's status, title, description, doneMeans, waitingNote, or questions. Set status='needs_you' with questions to ask the owner.",
            "item_comment" => "Record a comment on a Flint Item as the current agent.",
            "item_link" => "Link a worker, pull request, URL, session or worktree to a Flint Item.",
            "item_done" => "Mark a Flint Item as done.",
            "item_cancel" => "Cancel a Flint Item with a required reason.",
            "item_close" => "Close a Flint Item as done or cancelled. Cancellation requires a reason.",
            "memory_search" => "Search Flint Memory 2.0 across global, workspace, and session memories.",
            "memory_remember" => "Save a durable fact, decision, or preference into Flint Memory 2.0.",
            "memory_forget" => "Forget (delete) a memory entry from Flint Memory 2.0 by id.",
            _ => unreachable!(),
        }.to_owned()
    }

    fn input_schema(&self) -> Value {
        let text = || json!({"type":"string"});
        let questions_schema = || {
            json!({
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"},
                        "prompt": {"type": "string"},
                        "options": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "label": {"type": "string"},
                                    "description": {"type": "string"},
                                    "recommended": {"type": "boolean"}
                                },
                                "required": ["label"]
                            }
                        }
                    },
                    "required": ["id", "prompt"]
                }
            })
        };

        match self.0 {
            "memory_search" => {
                return json!({
                    "type": "object",
                    "properties": {
                        "query": text(),
                        "limit": {"type": "integer"},
                        "scope": {"type": "string"}
                    },
                    "required": ["query"],
                    "additionalProperties": false
                });
            }
            "memory_remember" => {
                return json!({
                    "type": "object",
                    "properties": {
                        "text": text(),
                        "tags": {"type": "array", "items": {"type": "string"}},
                        "scope": {"type": "string"}
                    },
                    "required": ["text"],
                    "additionalProperties": false
                });
            }
            "memory_forget" => {
                return json!({
                    "type": "object",
                    "properties": {
                        "id": text()
                    },
                    "required": ["id"],
                    "additionalProperties": false
                });
            }
            _ => {}
        }

        let mut fields = serde_json::Map::new();
        let mut required = Vec::new();
        if !matches!(self.0, "item_create" | "item_add" | "item_list") {
            fields.insert(
                "item".to_owned(),
                json!({"anyOf":[{"type":"integer"},{"type":"string"}]}),
            );
            required.push("item");
        }
        match self.0 {
            "item_list" => {
                fields.insert("all".to_owned(), json!({"type":"boolean"}));
                fields.insert(
                    "status".to_owned(),
                    json!({"enum":["planned","in_progress","needs_you","waiting","done","cancelled"]}),
                );
            }
            "item_create" | "item_add" | "item_update" | "item_set" => {
                for field in ["title", "description", "doneMeans", "waitingNote"] {
                    fields.insert(field.to_owned(), text());
                }
                fields.insert(
                    "status".into(),
                    json!({"enum":["planned","in_progress","needs_you","waiting","done","cancelled"]}),
                );
                fields.insert("questions".into(), questions_schema());
                if matches!(self.0, "item_create" | "item_add") {
                    required.push("title");
                } else {
                    fields.insert("expectedVersion".into(), json!({"type":"integer"}));
                }
            }
            "item_comment" => {
                fields.insert("text".into(), text());
                required.push("text");
            }
            "item_link" => {
                fields.insert(
                    "kind".into(),
                    json!({"enum":["worker","pr","url","session","worktree"]}),
                );
                fields.insert("target".into(), text());
                fields.insert("label".into(), text());
                required.extend(["kind", "target"]);
            }
            "item_done" => {
                fields.insert("expectedVersion".into(), json!({"type":"integer"}));
                fields.insert("reason".into(), text());
            }
            "item_cancel" => {
                fields.insert("expectedVersion".into(), json!({"type":"integer"}));
                fields.insert("reason".into(), text());
                required.push("reason");
            }
            "item_close" => {
                fields.insert("status".into(), json!({"enum":["done","cancelled"]}));
                fields.insert("expectedVersion".into(), json!({"type":"integer"}));
                fields.insert("reason".into(), text());
                required.push("status");
            }
            _ => {}
        }
        json!({"type":"object","properties":fields,"required":required,"additionalProperties":true})
    }

    fn is_readonly(&self) -> bool {
        matches!(self.0, "item_list" | "item_show" | "memory_search")
    }

    fn permission_intents(
        &self,
        input: &Value,
        _context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<PermissionIntent>> {
        if matches!(self.0, "memory_search" | "memory_remember" | "memory_forget") {
            return Ok(vec![PermissionIntent::new(
                if self.is_readonly() {
                    "memory.read"
                } else {
                    "memory.write"
                },
                vec!["memory:*".to_string()],
            )]);
        }
        let target = match input
            .get("item")
            .or_else(|| input.get("itemId"))
            .or_else(|| input.get("item_id"))
            .or_else(|| input.get("number"))
        {
            Some(Value::String(id)) => format!("item:{id}"),
            Some(Value::Number(number)) => format!("item:{number}"),
            _ => "item:*".to_string(),
        };
        Ok(vec![PermissionIntent::new(
            if self.is_readonly() {
                "item.read"
            } else {
                "item.write"
            },
            vec![target],
        )])
    }

    async fn call_impl(
        &self,
        input: &Value,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<ToolResult>> {
        if context
            .workspace
            .as_ref()
            .is_some_and(|workspace| workspace.is_remote())
        {
            return Err(OpenBitFunError::tool(
                "Flint orchestration tools are unavailable from remote workspaces",
            ));
        }
        let (name, input) = (self.0, input.clone());
        let session_id = context.session_id.clone();
        let workspace_path = context
            .workspace_root()
            .map(|path| path.to_string_lossy().into_owned());
        let result =
            tokio::task::spawn_blocking(move || invoke(name, input, workspace_path, session_id))
                .await
                .map_err(|error| OpenBitFunError::tool(error.to_string()))?
                .map_err(|error| OpenBitFunError::tool(error.to_string()))?;
        Ok(vec![ToolResult::Result {
            result_for_assistant: Some(result.to_string()),
            data: result,
            image_attachments: None,
        }])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agentic::tools::framework::ToolExposure;

    #[test]
    fn flint_item_and_memory_tools_have_direct_exposure_and_valid_schemas() {
        for name in [
            "item_add",
            "item_create",
            "item_list",
            "item_show",
            "item_set",
            "item_update",
            "item_comment",
            "item_link",
            "item_done",
            "item_cancel",
            "item_close",
            "memory_search",
            "memory_remember",
            "memory_forget",
        ] {
            let tool = FlintItemTool::new(name);
            assert_eq!(tool.name(), name);
            assert_eq!(tool.default_exposure(), ToolExposure::Direct);
            assert!(!tool.short_description().is_empty());
            assert_eq!(tool.input_schema()["type"], json!("object"));
        }
    }

    #[test]
    fn item_add_parses_needs_you_with_questions_and_optional_done_means() {
        let parsed: FlexibleCreateItem = serde_json::from_value(json!({
            "title": "选定首页主题配色方案",
            "status": "needs_you",
            "questions": [{
                "id": "q1",
                "prompt": "你偏好哪套配色？",
                "options": [
                    { "label": "Warm Paper", "recommended": true },
                    { "label": "Mineral Slate" }
                ]
            }]
        }))
        .expect("flexible create item");
        assert_eq!(parsed.title, "选定首页主题配色方案");
        assert_eq!(parsed.status, Some(ItemStatus::NeedsYou));
        assert_eq!(parsed.questions.as_ref().map(Vec::len), Some(1));
        assert!(parsed.done_means.is_none());
    }
}

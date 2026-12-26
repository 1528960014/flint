//! Unit tests for the local orchestration MCP server core.
//!
//! The backend here is in-memory: it proves the protocol, argument validation,
//! error codes and injection contracts without a database, socket or process.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::{json, Value};

use super::acp_injection::{
    authenticate_loopback_token, build_external_injections, build_injection,
    generate_session_token, is_loopback_url, loopback_server_for_workspace, register_loopback_base,
    AcpHarness, FlintMcpTransport, InjectionError, InjectionRequest,
};
use super::cli_bridge::{
    call_and_render, normalize_command, resolve_tool_name, CliOutputFormat, FlintCliCall,
};
use super::primitives::{
    comment_request_id, timestamp_now, BoardPostRequest, BoardPostResponse,
    FlintOrchestrationTools, ItemAddRequest, ItemCloseRequest, ItemCommentRequest, ItemDetailView,
    ItemEventView, ItemKey, ItemListFilter, ItemSetRequest, ItemSummary, ItemView, MemoryBackend,
    MemoryForgetRequest, MemoryRecord, MemoryRememberRequest, MemorySearchRequest, NewChatRequest,
    NewChatResponse, OrchestrationBackend, WorkerListFilter, WorkerReadRequest, WorkerReadResponse,
    WorkerSendRequest, WorkerStartRequest, WorkerStopRequest, WorkerView, MAX_ADVERSARIAL_ROUNDS,
};
use super::protocol::{
    error_code, McpServer, McpToolError, McpTransport, ToolProvider, LATEST_PROTOCOL_VERSION,
};
use crate::orchestration::WorkerStatus;

// ---------------------------------------------------------------------------
// In-memory fake backend
// ---------------------------------------------------------------------------

struct FakeItemRecord {
    view: ItemView,
    events: Vec<ItemEventView>,
}

#[derive(Default)]
struct FakeState {
    next_id: u64,
    next_seq: i64,
    next_number: i64,
    workers: HashMap<String, WorkerView>,
    items: HashMap<String, FakeItemRecord>,
    comments: HashMap<(String, String), ItemEventView>,
    cargo_holder: Option<String>,
    posts: Vec<BoardPostResponse>,
    sessions: Vec<String>,
}

#[derive(Default)]
struct FakeBackend {
    state: Mutex<FakeState>,
}

impl FakeBackend {
    fn lock(&self) -> Result<MutexGuard<'_, FakeState>, McpToolError> {
        self.state
            .lock()
            .map_err(|_| McpToolError::internal("fake backend poisoned"))
    }

    fn next_id(state: &mut FakeState, prefix: &str) -> String {
        let id = format!("{prefix}{}", state.next_id);
        state.next_id += 1;
        id
    }

    fn find_item_id(state: &FakeState, key: &ItemKey) -> Option<String> {
        state
            .items
            .values()
            .find(|record| match key {
                ItemKey::Id(id) => &record.view.id == id,
                ItemKey::Number(number) => record.view.number == *number,
            })
            .map(|record| record.view.id.clone())
    }
}

fn not_found(what: &str) -> McpToolError {
    McpToolError::not_found(format!("{what} not found"))
}

impl OrchestrationBackend for FakeBackend {
    fn worker_start(&self, request: WorkerStartRequest) -> Result<WorkerView, McpToolError> {
        let mut state = self.lock()?;
        let id = Self::next_id(&mut state, "w");
        if request.cargo_exclusive {
            if let Some(holder) = &state.cargo_holder {
                return Err(McpToolError::cargo_lock_busy(holder));
            }
            state.cargo_holder = Some(id.clone());
        }
        let workspace_root = request
            .workspace_root
            .clone()
            .unwrap_or_else(|| ".".to_string());
        let worktree_path = if request.isolate {
            Some(format!("{workspace_root}/.worktrees/{id}"))
        } else {
            request.worktree_path.clone()
        };
        let view = WorkerView {
            id: id.clone(),
            title: request.title,
            status: WorkerStatus::Starting,
            item_id: request.item_id,
            engine: request.engine.unwrap_or_else(|| "standard".to_string()),
            model: request.model,
            worktree_path,
            branch: request.branch,
            session_id: None,
            last_report: None,
            started_at: timestamp_now(),
            updated_at: timestamp_now(),
            cargo_exclusive: request.cargo_exclusive,
        };
        state.workers.insert(id, view.clone());
        Ok(view)
    }

    fn worker_send(&self, request: WorkerSendRequest) -> Result<WorkerView, McpToolError> {
        let mut state = self.lock()?;
        let worker = state
            .workers
            .get_mut(&request.worker_id)
            .ok_or_else(|| not_found("Worker"))?;
        if worker.status.is_terminal() {
            return Err(McpToolError::forbidden("Worker is already terminal"));
        }
        worker.status = WorkerStatus::Working;
        worker.last_report = Some(request.content);
        worker.updated_at = timestamp_now();
        Ok(worker.clone())
    }

    fn worker_list(&self, filter: WorkerListFilter) -> Result<Vec<WorkerView>, McpToolError> {
        let state = self.lock()?;
        Ok(state
            .workers
            .values()
            .filter(|worker| {
                if !filter.all && worker.status.is_terminal() {
                    return false;
                }
                if let Some(status) = &filter.status {
                    if worker.status.as_str() != status {
                        return false;
                    }
                }
                if let Some(item_id) = &filter.item_id {
                    if worker.item_id.as_deref() != Some(item_id.as_str()) {
                        return false;
                    }
                }
                true
            })
            .cloned()
            .collect())
    }

    fn worker_read(&self, request: WorkerReadRequest) -> Result<WorkerReadResponse, McpToolError> {
        let state = self.lock()?;
        let worker = state
            .workers
            .get(&request.worker_id)
            .ok_or_else(|| not_found("Worker"))?;
        Ok(WorkerReadResponse {
            worker: worker.clone(),
            transcript: worker.last_report.clone().unwrap_or_default(),
            transcript_truncated: false,
        })
    }

    fn worker_stop(&self, request: WorkerStopRequest) -> Result<WorkerView, McpToolError> {
        let mut state = self.lock()?;
        let worker = state
            .workers
            .get_mut(&request.worker_id)
            .ok_or_else(|| not_found("Worker"))?;
        if !worker.status.is_terminal() {
            worker.status = WorkerStatus::Stopped;
        }
        if let Some(reason) = request.reason {
            worker.last_report = Some(reason);
        }
        worker.updated_at = timestamp_now();
        let view = worker.clone();
        if state.cargo_holder.as_deref() == Some(view.id.as_str()) {
            state.cargo_holder = None;
        }
        Ok(view)
    }

    fn item_add(&self, request: ItemAddRequest) -> Result<ItemView, McpToolError> {
        let mut state = self.lock()?;
        state.next_number += 1;
        let id = Self::next_id(&mut state, "i");
        state.next_seq += 1;
        let now = timestamp_now();
        let view = ItemView {
            id: id.clone(),
            number: state.next_number,
            version: 1,
            title: request.title,
            description: request.description,
            done_means: request.done_means,
            status: "planned".to_string(),
            waiting_note: None,
            workspace_path: request.workspace_path,
            session_id: request.session_id,
            last_event_id: None,
            updated_at: now.clone(),
        };
        let created = ItemEventView {
            id: format!("{id}-e0"),
            seq: 1,
            kind: "created".to_string(),
            author: "agent".to_string(),
            body: view.title.clone(),
            metadata: None,
            created_at: now,
        };
        state.items.insert(
            id,
            FakeItemRecord {
                view: view.clone(),
                events: vec![created],
            },
        );
        Ok(view)
    }

    fn item_show(&self, key: ItemKey) -> Result<ItemDetailView, McpToolError> {
        let state = self.lock()?;
        let id = Self::find_item_id(&state, &key).ok_or_else(|| not_found("Item"))?;
        let record = state.items.get(&id).ok_or_else(|| not_found("Item"))?;
        Ok(ItemDetailView {
            item: record.view.clone(),
            events: record.events.clone(),
        })
    }

    fn item_list(&self, filter: ItemListFilter) -> Result<Vec<ItemSummary>, McpToolError> {
        let state = self.lock()?;
        let mut items: Vec<ItemSummary> = state
            .items
            .values()
            .filter(|record| {
                if !filter.all && matches!(record.view.status.as_str(), "done" | "cancelled") {
                    return false;
                }
                if let Some(status) = &filter.status {
                    if &record.view.status != status {
                        return false;
                    }
                }
                true
            })
            .map(|record| ItemSummary {
                id: record.view.id.clone(),
                number: record.view.number,
                version: record.view.version,
                title: record.view.title.clone(),
                status: record.view.status.clone(),
                updated_at: record.view.updated_at.clone(),
            })
            .collect();
        items.sort_by_key(|item| item.number);
        if let Some(limit) = filter.limit {
            items.truncate(limit as usize);
        }
        Ok(items)
    }

    fn item_comment(&self, request: ItemCommentRequest) -> Result<ItemEventView, McpToolError> {
        let key = request.key.clone().resolve()?;
        let mut state = self.lock()?;
        let item_id = Self::find_item_id(&state, &key).ok_or_else(|| not_found("Item"))?;
        if let Some(request_id) = &request.request_id {
            if let Some(event) = state.comments.get(&(item_id.clone(), request_id.clone())) {
                return Ok(event.clone());
            }
        }
        let event_id = Self::next_id(&mut state, "e");
        state.next_seq += 1;
        let seq = state.next_seq;
        let event = ItemEventView {
            id: event_id.clone(),
            seq,
            kind: "comment".to_string(),
            author: request.author.unwrap_or_else(|| "agent".to_string()),
            body: request.text,
            metadata: None,
            created_at: timestamp_now(),
        };
        {
            let record = state
                .items
                .get_mut(&item_id)
                .ok_or_else(|| not_found("Item"))?;
            record.view.version += 1;
            record.view.last_event_id = Some(event_id);
            record.view.updated_at = timestamp_now();
            record.events.push(event.clone());
        }
        if let Some(request_id) = request.request_id {
            state.comments.insert((item_id, request_id), event.clone());
        }
        Ok(event)
    }

    fn item_set(&self, request: ItemSetRequest) -> Result<ItemView, McpToolError> {
        let key = request.key.clone().resolve()?;
        let mut state = self.lock()?;
        let item_id = Self::find_item_id(&state, &key).ok_or_else(|| not_found("Item"))?;
        let record = state
            .items
            .get_mut(&item_id)
            .ok_or_else(|| not_found("Item"))?;
        if record.view.version != request.expected_version {
            return Err(McpToolError::version_conflict(
                request.expected_version,
                record.view.version,
            ));
        }
        if let Some(title) = request.title {
            record.view.title = title;
        }
        if let Some(description) = request.description {
            record.view.description = description;
        }
        if let Some(done_means) = request.done_means {
            record.view.done_means = done_means;
        }
        if let Some(status) = request.status {
            record.view.status = status;
        }
        if let Some(note) = request.waiting_note {
            record.view.waiting_note = Some(note);
        }
        record.view.version += 1;
        record.view.updated_at = timestamp_now();
        Ok(record.view.clone())
    }

    fn item_done(&self, request: ItemCloseRequest) -> Result<ItemView, McpToolError> {
        self.close_item(request, "done")
    }

    fn item_cancel(&self, request: ItemCloseRequest) -> Result<ItemView, McpToolError> {
        self.close_item(request, "cancelled")
    }

    fn new_chat(&self, request: NewChatRequest) -> Result<NewChatResponse, McpToolError> {
        let mut state = self.lock()?;
        let session_id = Self::next_id(&mut state, "s");
        state.sessions.push(session_id.clone());
        Ok(NewChatResponse {
            session_id: session_id.clone(),
            handoff_path: request
                .handoff
                .map(|_| format!(".flint/handoffs/{session_id}.md")),
            summary: request.title,
        })
    }

    fn board_post(&self, request: BoardPostRequest) -> Result<BoardPostResponse, McpToolError> {
        let mut state = self.lock()?;
        let post_id = Self::next_id(&mut state, "p");
        let response = BoardPostResponse {
            post_id,
            board_id: request.board_id,
            element: request.element,
            round: request.round,
            target_element: request.target_element,
            lock_acquired: request.lock.is_some(),
        };
        state.posts.push(response.clone());
        Ok(response)
    }
}

impl FakeBackend {
    fn close_item(
        &self,
        request: ItemCloseRequest,
        status: &str,
    ) -> Result<ItemView, McpToolError> {
        let key = request.key.clone().resolve()?;
        let mut state = self.lock()?;
        let item_id = Self::find_item_id(&state, &key).ok_or_else(|| not_found("Item"))?;
        let record = state
            .items
            .get_mut(&item_id)
            .ok_or_else(|| not_found("Item"))?;
        if record.view.version != request.expected_version {
            return Err(McpToolError::version_conflict(
                request.expected_version,
                record.view.version,
            ));
        }
        record.view.status = status.to_string();
        record.view.waiting_note = None;
        record.view.version += 1;
        record.view.updated_at = timestamp_now();
        Ok(record.view.clone())
    }
}

#[derive(Default)]
struct FakeMemory {
    records: Mutex<Vec<MemoryRecord>>,
}

impl MemoryBackend for FakeMemory {
    fn memory_search(
        &self,
        request: MemorySearchRequest,
    ) -> Result<Vec<MemoryRecord>, McpToolError> {
        let records = self
            .records
            .lock()
            .map_err(|_| McpToolError::internal("memory poisoned"))?;
        let limit = request.limit.unwrap_or(10) as usize;
        Ok(records
            .iter()
            .filter(|record| record.text.contains(request.query.as_str()))
            .take(limit)
            .cloned()
            .collect())
    }

    fn memory_remember(
        &self,
        request: MemoryRememberRequest,
    ) -> Result<MemoryRecord, McpToolError> {
        let mut records = self
            .records
            .lock()
            .map_err(|_| McpToolError::internal("memory poisoned"))?;
        let record = MemoryRecord {
            id: format!("m{}", records.len()),
            text: request.text,
            score: 1.0,
            tags: request.tags,
        };
        records.push(record.clone());
        Ok(record)
    }

    fn memory_forget(&self, request: MemoryForgetRequest) -> Result<bool, McpToolError> {
        let mut records = self
            .records
            .lock()
            .map_err(|_| McpToolError::internal("memory poisoned"))?;
        let before = records.len();
        records.retain(|record| record.id != request.id);
        Ok(records.len() != before)
    }
}

fn tools() -> FlintOrchestrationTools<FakeBackend> {
    FlintOrchestrationTools::new(FakeBackend::default())
        .with_default_workspace_root("C:/work/flint")
}

fn server_with<P: ToolProvider + 'static>(provider: P) -> McpServer {
    McpServer::new(Arc::new(provider), "test-token").with_workspace_root("C:/work/flint")
}

fn call(tools: &FlintOrchestrationTools<FakeBackend>, name: &str, args: Value) -> Value {
    tools
        .call_tool(name, &args)
        .unwrap_or_else(|error| panic!("{name} failed: {error}"))
        .value
}

fn call_error(
    tools: &FlintOrchestrationTools<FakeBackend>,
    name: &str,
    args: Value,
) -> McpToolError {
    match tools.call_tool(name, &args) {
        Ok(result) => panic!("{name} unexpectedly succeeded: {result:?}"),
        Err(error) => error,
    }
}

// ---------------------------------------------------------------------------
// Protocol framing and dispatch
// ---------------------------------------------------------------------------

#[test]
fn json_rpc_framing_rejects_garbage_without_panicking() {
    let server = server_with(tools());
    let malformed = server
        .handle_payload("not json")
        .expect("parse error response");
    let value: Value = serde_json::from_str(malformed.trim()).expect("valid response frame");
    assert_eq!(value["error"]["code"], json!(error_code::PARSE_ERROR));
    assert!(value["id"].is_null());
    assert!(malformed.ends_with('\n'));

    let bad_version = server
        .handle_payload(r#"{"jsonrpc":"1.0","id":1,"method":"ping"}"#)
        .expect("invalid request response");
    let value: Value = serde_json::from_str(bad_version.trim()).expect("valid response frame");
    assert_eq!(value["error"]["code"], json!(error_code::INVALID_REQUEST));

    let unknown = server
        .handle_payload(r#"{"jsonrpc":"2.0","id":2,"method":"nope"}"#)
        .expect("method not found response");
    let value: Value = serde_json::from_str(unknown.trim()).expect("valid response frame");
    assert_eq!(value["error"]["code"], json!(error_code::METHOD_NOT_FOUND));

    assert!(server
        .handle_payload(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#)
        .is_none());
    assert!(server.is_initialized());
}

#[test]
fn initialize_ping_and_tools_list_round_trip() {
    let server = server_with(tools());

    assert!(server.authorize(Some("test-token")).is_ok());
    assert_eq!(
        server.authorize(None).unwrap_err().code,
        error_code::FORBIDDEN
    );
    assert_eq!(
        server.authorize(Some("wrong")).unwrap_err().code,
        error_code::FORBIDDEN
    );

    let init = server
        .dispatch("initialize", &json!({ "protocolVersion": "2025-06-18" }))
        .expect("initialize");
    assert_eq!(init["protocolVersion"], json!("2025-06-18"));
    assert_eq!(init["serverInfo"]["name"], json!("flint-orchestration"));
    assert!(init["capabilities"]["tools"].is_object());

    let future = server
        .dispatch("initialize", &json!({ "protocolVersion": "1999-01-01" }))
        .expect("initialize fallback");
    assert_eq!(future["protocolVersion"], json!(LATEST_PROTOCOL_VERSION));

    assert_eq!(
        server.dispatch("ping", &json!({})).expect("ping"),
        json!({})
    );

    let listed = server
        .dispatch("tools/list", &json!({}))
        .expect("tools/list");
    let names: Vec<&str> = listed["tools"]
        .as_array()
        .expect("tools array")
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    for expected in [
        "worker_start",
        "worker_send",
        "worker_list",
        "worker_read",
        "worker_stop",
        "item_add",
        "item_show",
        "item_list",
        "item_comment",
        "item_set",
        "item_done",
        "item_cancel",
        "new_chat",
        "board_post",
    ] {
        assert!(names.contains(&expected), "missing tool {expected}");
    }
    assert!(!names.contains(&"memory_search"));
}

#[test]
fn stdio_transport_serves_frames_until_eof() {
    struct QueueTransport {
        incoming: VecDeque<String>,
        outgoing: Vec<String>,
    }
    impl McpTransport for QueueTransport {
        fn recv(&mut self) -> Result<Option<String>, McpToolError> {
            Ok(self.incoming.pop_front())
        }
        fn send(&mut self, frame: &str) -> Result<(), McpToolError> {
            self.outgoing.push(frame.to_string());
            Ok(())
        }
    }

    let server = server_with(tools());
    let mut transport = QueueTransport {
        incoming: VecDeque::from(vec![
            json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }).to_string(),
            json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }).to_string(),
            json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }).to_string(),
        ]),
        outgoing: Vec::new(),
    };
    server.serve(&mut transport).expect("serve");
    assert_eq!(transport.outgoing.len(), 2);
    assert!(transport.outgoing[0].contains("\"id\":1"));
    assert!(transport.outgoing[1].contains("worker_start"));
}

#[test]
fn tool_call_schema_violations_never_reach_the_backend() {
    let tools = tools();
    let missing = call_error(&tools, "worker_start", json!({ "title": "x" }));
    assert_eq!(missing.code, error_code::INVALID_PARAMS);
    assert!(missing.message.contains("prompt"));

    let wrong_type = call_error(
        &tools,
        "worker_start",
        json!({ "prompt": "do it", "isolate": "yes" }),
    );
    assert_eq!(wrong_type.code, error_code::INVALID_PARAMS);

    let unexpected = call_error(
        &tools,
        "worker_list",
        json!({ "status": "working", "bogus": true }),
    );
    assert_eq!(unexpected.code, error_code::INVALID_PARAMS);
    assert!(unexpected.message.contains("bogus"));

    let bad_mode = call_error(
        &tools,
        "worker_send",
        json!({ "workerId": "w0", "content": "go", "mode": "shout" }),
    );
    assert_eq!(bad_mode.code, error_code::INVALID_PARAMS);
}

// ---------------------------------------------------------------------------
// Worker primitives
// ---------------------------------------------------------------------------

#[test]
fn worker_start_requires_a_scope_and_one_worktree_source() {
    let tools = tools();

    let conflicting = call_error(
        &tools,
        "worker_start",
        json!({ "prompt": "fix", "isolate": true, "worktreePath": "C:/work/wt" }),
    );
    assert_eq!(conflicting.code, error_code::INVALID_PARAMS);

    let unscoped = FlintOrchestrationTools::new(FakeBackend::default());
    let error = call_error(&unscoped, "worker_start", json!({ "prompt": "fix" }));
    assert_eq!(error.code, error_code::INVALID_PARAMS);
    assert!(error.message.contains("workspaceRoot"));
}

#[test]
fn worker_lifecycle_and_single_cargo_slot() {
    let tools = tools();
    let worker = call(
        &tools,
        "worker_start",
        json!({
            "prompt": "Implement the parser",
            "itemId": "item-1",
            "engine": "codex",
            "model": "gpt-5",
            "isolate": true,
            "cargoExclusive": true
        }),
    );
    let worker_id = worker["id"].as_str().expect("worker id").to_string();
    assert_eq!(worker["status"], json!("starting"));
    assert_eq!(worker["engine"], json!("codex"));
    assert!(worker["worktreePath"]
        .as_str()
        .expect("worktree")
        .contains(".worktrees"));
    // Title defaults to the first prompt line.
    assert_eq!(worker["title"], json!("Implement the parser"));

    let second = call_error(
        &tools,
        "worker_start",
        json!({ "prompt": "Compile", "cargoExclusive": true }),
    );
    assert_eq!(second.code, error_code::CARGO_LOCK_BUSY);
    assert_eq!(
        second
            .data
            .as_ref()
            .and_then(|data| data["holder"].as_str()),
        Some(worker_id.as_str())
    );

    let sent = call(
        &tools,
        "worker_send",
        json!({ "workerId": worker_id, "content": "Use winnow", "mode": "steer" }),
    );
    assert_eq!(sent["status"], json!("working"));

    let listed = call(&tools, "worker_list", json!({ "status": "working" }));
    assert_eq!(listed["workers"].as_array().map(Vec::len), Some(1));

    let read = call(
        &tools,
        "worker_read",
        json!({ "workerId": worker_id, "tail": 5 }),
    );
    assert_eq!(read["transcript"], json!("Use winnow"));

    let stopped = call(
        &tools,
        "worker_stop",
        json!({ "workerId": worker_id, "reason": "done" }),
    );
    assert_eq!(stopped["status"], json!("stopped"));

    let hidden = call(&tools, "worker_list", json!({}));
    assert_eq!(hidden["workers"].as_array().map(Vec::len), Some(0));
    let all = call(&tools, "worker_list", json!({ "all": true }));
    assert_eq!(all["workers"].as_array().map(Vec::len), Some(1));

    // Stopping released the single-cargo slot.
    let replacement = call(
        &tools,
        "worker_start",
        json!({ "prompt": "Compile", "cargoExclusive": true }),
    );
    assert_eq!(replacement["status"], json!("starting"));

    let unknown = call_error(&tools, "worker_stop", json!({ "workerId": "missing" }));
    assert_eq!(unknown.code, error_code::NOT_FOUND);
}

// ---------------------------------------------------------------------------
// Item primitives
// ---------------------------------------------------------------------------

#[test]
fn item_ledger_uses_optimistic_versions_and_idempotent_comments() {
    let tools = tools();
    let added = call(
        &tools,
        "item_add",
        json!({
            "title": "Ship M12",
            "doneMeans": "cargo test passes",
            "workspacePath": "C:/work/flint"
        }),
    );
    let item_id = added["id"].as_str().expect("item id").to_string();
    assert_eq!(added["version"], json!(1));
    assert_eq!(added["number"], json!(1));

    let updated = call(
        &tools,
        "item_set",
        json!({
            "id": item_id,
            "expectedVersion": 1,
            "status": "in_progress",
            "waitingNote": "building"
        }),
    );
    assert_eq!(updated["version"], json!(2));
    assert_eq!(updated["status"], json!("in_progress"));

    let stale = call_error(
        &tools,
        "item_set",
        json!({ "id": item_id, "expectedVersion": 1, "title": "stale" }),
    );
    assert_eq!(stale.code, error_code::VERSION_CONFLICT);
    assert_eq!(
        stale
            .data
            .as_ref()
            .and_then(|data| data["actualVersion"].as_i64()),
        Some(2)
    );

    let request_id = comment_request_id();
    let first = call(
        &tools,
        "item_comment",
        json!({
            "number": 1,
            "text": "Build started",
            "author": "worker",
            "sessionId": "s1",
            "requestId": request_id
        }),
    );
    let replay = call(
        &tools,
        "item_comment",
        json!({
            "number": 1,
            "text": "Build started",
            "author": "worker",
            "requestId": request_id
        }),
    );
    assert_eq!(first["id"], replay["id"]);

    let detail = call(&tools, "item_show", json!({ "number": 1 }));
    assert_eq!(detail["item"]["version"], json!(3));
    assert_eq!(detail["events"].as_array().map(Vec::len), Some(2));

    let done = call(
        &tools,
        "item_done",
        json!({ "id": item_id, "expectedVersion": 3, "reason": "shipped" }),
    );
    assert_eq!(done["status"], json!("done"));
    assert_eq!(done["version"], json!(4));

    let active = call(&tools, "item_list", json!({}));
    assert_eq!(active["items"].as_array().map(Vec::len), Some(0));
    let all = call(&tools, "item_list", json!({ "all": true }));
    assert_eq!(all["items"].as_array().map(Vec::len), Some(1));

    let cancel_done = call(
        &tools,
        "item_cancel",
        json!({ "id": item_id, "expectedVersion": 4 }),
    );
    assert_eq!(cancel_done["status"], json!("cancelled"));

    let missing_version = call_error(&tools, "item_done", json!({ "id": item_id }));
    assert_eq!(missing_version.code, error_code::INVALID_PARAMS);

    let missing_key = call_error(&tools, "item_show", json!({}));
    assert_eq!(missing_key.code, error_code::INVALID_PARAMS);

    let unknown_item = call_error(&tools, "item_show", json!({ "number": 99 }));
    assert_eq!(unknown_item.code, error_code::NOT_FOUND);
}

// ---------------------------------------------------------------------------
// New chat, board, memory
// ---------------------------------------------------------------------------

#[test]
fn new_chat_writes_a_handoff_and_starts_a_fresh_session() {
    let tools = tools();
    let response = call(
        &tools,
        "new_chat",
        json!({
            "fromSessionId": "s-old",
            "handoff": "M12 core authored; wiring pending",
            "title": "M12 wiring"
        }),
    );
    let session_id = response["sessionId"].as_str().expect("session id");
    assert!(session_id.starts_with('s'));
    assert_eq!(
        response["handoffPath"],
        json!(format!(".flint/handoffs/{session_id}.md"))
    );
    assert_eq!(response["summary"], json!("M12 wiring"));
}

#[test]
fn board_post_caps_adversarial_bounces_at_two() {
    let tools = tools();
    let allowed = call(
        &tools,
        "board_post",
        json!({
            "boardId": "m14-swarm",
            "element": "architect",
            "body": "Review the parser plan",
            "targetElement": "@rust-impl",
            "round": MAX_ADVERSARIAL_ROUNDS,
            "budget": { "tokens": 4000, "wallClockSecs": 120 },
            "lock": { "resource": "file:src/parser.rs", "owner": "architect" }
        }),
    );
    assert_eq!(allowed["round"], json!(2));
    assert_eq!(allowed["targetElement"], json!("rust-impl"));
    assert_eq!(allowed["lockAcquired"], json!(true));

    let rejected = call_error(
        &tools,
        "board_post",
        json!({
            "boardId": "m14-swarm",
            "element": "architect",
            "body": "One more bounce",
            "round": 3
        }),
    );
    assert_eq!(rejected.code, error_code::BUDGET_EXCEEDED);
    assert_eq!(
        rejected
            .data
            .as_ref()
            .and_then(|data| data["maxRounds"].as_u64()),
        Some(2)
    );

    let self_target = call_error(
        &tools,
        "board_post",
        json!({
            "boardId": "m14-swarm",
            "element": "architect",
            "body": "Echo",
            "targetElement": "@architect"
        }),
    );
    assert_eq!(self_target.code, error_code::INVALID_PARAMS);

    let oversized = call_error(
        &tools,
        "board_post",
        json!({
            "boardId": "m14-swarm",
            "element": "architect",
            "body": "x".repeat(8_001)
        }),
    );
    assert_eq!(oversized.code, error_code::BUDGET_EXCEEDED);
}

#[test]
fn memory_tools_appear_only_when_memory_is_installed() {
    let without = tools();
    assert!(!without
        .list_tools()
        .iter()
        .any(|tool| tool.name == "memory_search"));
    let unavailable = call_error(&without, "memory_search", json!({ "query": "m12" }));
    assert_eq!(unavailable.code, error_code::UNAVAILABLE);

    let memory = Arc::new(FakeMemory::default());
    let with = FlintOrchestrationTools::new(FakeBackend::default())
        .with_default_workspace_root("C:/work/flint")
        .with_memory(memory);
    assert!(with
        .list_tools()
        .iter()
        .any(|tool| tool.name == "memory_remember"));

    let remembered = call(
        &with,
        "memory_remember",
        json!({ "text": "cargo is single-slot", "tags": ["m12"] }),
    );
    let id = remembered["id"].as_str().expect("memory id").to_string();
    let found = call(&with, "memory_search", json!({ "query": "single-slot" }));
    assert_eq!(found["records"].as_array().map(Vec::len), Some(1));
    let forgotten = call(&with, "memory_forget", json!({ "id": id }));
    assert_eq!(forgotten["forgotten"], json!(true));
}

// ---------------------------------------------------------------------------
// ACP harness injection
// ---------------------------------------------------------------------------

/// Absolute, platform-neutral workspace root: injection validation runs on
/// both Windows and Unix CI, so a literal `C:/...` is not portable.
fn test_workspace() -> String {
    std::env::temp_dir()
        .join("flint-mcp-test-workspace")
        .to_string_lossy()
        .into_owned()
}

#[test]
fn injection_scopes_the_workspace_and_keeps_tokens_out_of_argv() {
    let token = "flt_session_fixture";
    let workspace = test_workspace();
    let injection = build_injection(
        InjectionRequest::new(AcpHarness::ClaudeCode, workspace.clone())
            .with_token(token)
            .with_command("flint-mcp"),
    )
    .expect("injection");

    assert_eq!(injection.config_path.as_deref(), Some(".mcp.json"));
    assert_eq!(
        injection.env.get("FLINT_MCP_TOKEN").map(String::as_str),
        Some(token)
    );
    assert_eq!(
        injection.env.get("FLINT_MCP_WORKSPACE").map(String::as_str),
        Some(workspace.as_str())
    );
    assert_eq!(
        injection.env.get("FLINT_MCP_TRANSPORT").map(String::as_str),
        Some("stdio")
    );
    assert!(!injection.args.iter().any(|arg| arg.contains(token)));
    assert!(!injection
        .stdio_command()
        .iter()
        .any(|arg| arg.contains(token)));

    let rendered: Value =
        serde_json::from_str(&injection.render_config()).expect("json config snippet");
    assert_eq!(
        rendered["mcpServers"]["flint-orchestration"]["command"],
        json!("flint-mcp")
    );
}

#[test]
fn injection_rejects_unsafe_roots_and_non_loopback_http() {
    let workspace = test_workspace();
    assert!(matches!(
        build_injection(InjectionRequest::new(
            AcpHarness::Codex,
            "relative/workspace"
        )),
        Err(InjectionError::WorkspaceNotAbsolute(_))
    ));
    #[cfg(windows)]
    let traversal = "C:/work/../other";
    #[cfg(not(windows))]
    let traversal = "/work/../other";
    assert!(matches!(
        build_injection(InjectionRequest::new(AcpHarness::Omp, traversal)),
        Err(InjectionError::WorkspaceTraversal(_))
    ));
    assert!(matches!(
        build_injection(
            InjectionRequest::new(AcpHarness::Opencode, workspace.clone())
                .with_transport(FlintMcpTransport::Http)
        ),
        Err(InjectionError::MissingHttpUrl)
    ));
    assert!(matches!(
        build_injection(
            InjectionRequest::new(AcpHarness::Opencode, workspace.clone())
                .with_transport(FlintMcpTransport::Http)
                .with_http_url("http://10.0.0.5:7331/mcp")
        ),
        Err(InjectionError::NonLoopbackHttpUrl(_))
    ));

    let loopback = build_injection(
        InjectionRequest::new(AcpHarness::Flint, workspace)
            .with_transport(FlintMcpTransport::Http)
            .with_http_url("http://127.0.0.1:7331/mcp"),
    )
    .expect("loopback http");
    assert_eq!(
        loopback.env.get("FLINT_MCP_URL").map(String::as_str),
        Some("http://127.0.0.1:7331/mcp")
    );
    assert!(loopback.args.contains(&"http".to_string()));

    assert!(is_loopback_url("http://[::1]:7331/mcp"));
    assert!(!is_loopback_url("https://example.com/mcp"));
    assert!(!is_loopback_url("file:///tmp/mcp"));
}

#[test]
fn every_external_harness_gets_a_distinct_rendered_entry() {
    let token = generate_session_token();
    assert!(token.starts_with("flt_"));
    let injections = build_external_injections(&test_workspace(), &token).expect("injections");
    assert_eq!(injections.len(), 5);

    for injection in &injections {
        assert_eq!(
            injection.env.get("FLINT_MCP_TOKEN").map(String::as_str),
            Some(token.as_str())
        );
        assert!(!injection.render_config().contains(".."));
    }

    let codex = injections
        .iter()
        .find(|injection| injection.harness == AcpHarness::Codex)
        .expect("codex injection");
    let codex_config = codex.render_config();
    assert!(codex_config.contains("[mcp_servers.flint-orchestration]"));
    assert!(codex_config.contains("FLINT_MCP_TOKEN"));

    let opencode = injections
        .iter()
        .find(|injection| injection.harness == AcpHarness::Opencode)
        .expect("opencode injection");
    let opencode_config: Value =
        serde_json::from_str(&opencode.render_config()).expect("opencode json");
    assert_eq!(
        opencode_config["mcp"]["flint-orchestration"]["type"],
        json!("local")
    );
}

// ---------------------------------------------------------------------------
// CLI bridge
// ---------------------------------------------------------------------------

#[test]
fn cli_subcommands_resolve_to_the_same_tool_surface() {
    assert_eq!(normalize_command("Worker_Start"), "worker start");
    assert_eq!(normalize_command("item-done"), "item done");
    assert_eq!(
        resolve_tool_name("worker_start").expect("worker_start"),
        "worker_start"
    );
    assert_eq!(
        resolve_tool_name("Worker-Start").expect("Worker-Start"),
        "worker_start"
    );
    assert_eq!(
        resolve_tool_name("item done").expect("item done"),
        "item_done"
    );
    assert_eq!(resolve_tool_name("new chat").expect("new chat"), "new_chat");
    let unknown = resolve_tool_name("deploy moon").expect_err("unknown subcommand");
    assert_eq!(unknown.code, error_code::METHOD_NOT_FOUND);
}

#[test]
fn cli_bridge_calls_the_backend_and_formats_output() {
    let tools = tools();
    let mut create = FlintCliCall::new(
        "item add",
        json!({ "title": "CLI fallback", "doneMeans": "formatted" }),
    );
    create.format = CliOutputFormat::Json;
    let (code, output) = call_and_render(&tools, &create);
    assert_eq!(code, 0);
    let parsed: Value = serde_json::from_str(&output).expect("json output");
    assert_eq!(parsed["tool"], json!("item_add"));
    assert_eq!(parsed["exitCode"], json!(0));

    let mut list = FlintCliCall::new("item list", json!({}));
    list.format = CliOutputFormat::Human;
    let (code, output) = call_and_render(&tools, &list);
    assert_eq!(code, 0);
    assert!(output.contains("1 item(s)"));

    let broken = FlintCliCall::new("item done", json!({ "number": 1 }));
    let (code, output) = call_and_render(&tools, &broken);
    assert_eq!(code, 2);
    assert!(output.starts_with("flint: error -32602"));
}

#[test]
fn loopback_tokens_are_workspace_scoped_and_secret_bound() {
    let first = tempfile::tempdir().expect("first workspace");
    let second = tempfile::tempdir().expect("second workspace");
    let first_key = dunce::canonicalize(first.path()).expect("canonical first");
    let second_key = dunce::canonicalize(second.path()).expect("canonical second");
    let first_root = first_key.to_string_lossy().into_owned();
    let second_root = second_key.to_string_lossy().into_owned();

    register_loopback_base("http://127.0.0.1:3210/mcp", b"host-secret-one");

    let first_endpoint = loopback_server_for_workspace(&first_root).expect("first endpoint");
    let second_endpoint = loopback_server_for_workspace(&second_root).expect("second endpoint");
    assert_ne!(first_endpoint.token, second_endpoint.token);
    assert_eq!(
        authenticate_loopback_token(&first_endpoint.token),
        Some(first_root.clone())
    );
    assert_eq!(
        authenticate_loopback_token(&second_endpoint.token),
        Some(second_root.clone())
    );

    use super::acp_injection::{authenticate_loopback_caller, loopback_server_for_session};
    let a = loopback_server_for_session(&first_root, "chief-a").unwrap();
    let b = loopback_server_for_session(&first_root, "chief-b").unwrap();
    assert_ne!(a.token, b.token);
    assert_eq!(authenticate_loopback_caller(&a.token), Some((first_root.clone(), Some("chief-a".into()))));
    assert_eq!(authenticate_loopback_caller(&first_endpoint.token), Some((first_root.clone(), None)));
    assert!(authenticate_loopback_caller(&a.token.replace("flint2.", "flint1.")).is_none());
    let forged = format!("{}.{}", a.token.rsplit_once('.').unwrap().0, b.token.rsplit_once('.').unwrap().1);
    assert!(authenticate_loopback_caller(&forged).is_none());

    let mut tampered = first_endpoint.token.clone();
    tampered.push('0');
    assert_eq!(authenticate_loopback_token(&tampered), None);
    assert_eq!(authenticate_loopback_token("flint1.zz.qq"), None);
    assert_eq!(authenticate_loopback_token("flint0.00.00"), None);
    assert_eq!(authenticate_loopback_token("not-a-token"), None);

    register_loopback_base("http://127.0.0.1:3210/mcp", b"host-secret-two");
    assert_eq!(authenticate_loopback_token(&first_endpoint.token), None);
    let rotated = loopback_server_for_workspace(&first_root).expect("rotated endpoint");
    assert_ne!(rotated.token, first_endpoint.token);
    assert_eq!(
        authenticate_loopback_token(&rotated.token),
        Some(first_root)
    );
}

#[cfg(feature = "flint-memory2")]
#[test]
fn super_agent_mcp_tools_allow_any_harness_to_orchestrate_and_query_chief_memory() {
    use super::SuperAgentMcpBackend;
    use flint_memory2::engine::InMemorySecretStore;
    use flint_super_agent::types::{MergeReview, WorkerRunStatus};
    use flint_super_agent::{
        ChiefMemoryBridge, MergeExecutor, MergeOutcome, MergeRequest, SuperAgentCoordinator,
        SuperAgentStore,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct ReviewMerger;

    #[async_trait::async_trait]
    impl MergeExecutor for ReviewMerger {
        async fn capture_review(&self, _req: &MergeRequest) -> anyhow::Result<MergeReview> {
            Ok(MergeReview {
                source_oid: "0123456789abcdef0123456789abcdef01234567".into(),
                target_ref: "refs/heads/main".into(),
            })
        }

        async fn execute_merge(&self, _req: &MergeRequest) -> MergeOutcome {
            panic!("handoff must not execute a merge")
        }
    }

    let dir = tempfile::tempdir().expect("super-agent mcp tempdir");
    let git = flint_host_paths::create_command("git")
        .args(["init", "--quiet"])
        .current_dir(dir.path())
        .output()
        .expect("run git init");
    assert!(
        git.status.success(),
        "{}",
        String::from_utf8_lossy(&git.stderr)
    );
    let store = SuperAgentStore::at(dir.path().join("sa.db"));
    let memory = ChiefMemoryBridge::new(
        store.clone(),
        dir.path().join("chief"),
        Arc::new(InMemorySecretStore::new()),
    );
    let coord = SuperAgentCoordinator::new(store, memory, Arc::new(ReviewMerger));
    let runtime = coord.clone();
    let launched = Arc::new(AtomicUsize::new(0));
    let launched_hook = Arc::clone(&launched);
    let bridge = Arc::new(
        SuperAgentMcpBackend::from_coordinator(coord).with_worker_launch_hook(Arc::new(
            move |_ws, worker| {
                assert_eq!(worker.status, WorkerRunStatus::Starting);
                assert!(runtime.begin_worker(&worker.id).expect("begin worker"));
                launched_hook.fetch_add(1, Ordering::SeqCst);
            },
        )),
    );

    let tools = tools().with_super_agent(bridge);
    let names: Vec<String> = tools.list_tools().into_iter().map(|t| t.name).collect();
    for expected in [
        "super_agent_overview",
        "super_agent_dispatch",
        "super_agent_reinforce",
        "super_agent_handoff",
        "super_agent_chief_search",
        "super_agent_distill_cooldown",
        "super_agent_patrol",
        "super_agent_dismiss_alert",
        "super_agent_cancel_mission",
    ] {
        assert!(
            names.iter().any(|n| n == expected),
            "missing MCP tool {expected}"
        );
    }

    // 1. An L1 assistant starts its squad of L0 workers.
    let dispatched = call(
        &tools,
        "super_agent_dispatch",
        json!({
            "callerTier": "assistant",
            "leadAssistantId": "hakimi",
            "title": "Cross-harness Super-Agent test",
            "kind": "squad",
            "workspacePath": dir.path().to_string_lossy(),
            "templateIds": ["coder", "verifier"]
        }),
    );
    let mission_id = dispatched["mission"]["id"].as_str().expect("mission id");
    let worker_id = dispatched["workers"][0]["id"].as_str().expect("worker id");
    assert_eq!(launched.load(Ordering::SeqCst), 1);

    // 2. Reinforce dynamically with read-only researcher
    let extra = call(
        &tools,
        "super_agent_reinforce",
        json!({ "missionId": mission_id, "templateId": "researcher" }),
    );
    assert_eq!(extra["templateId"], json!("researcher"));
    assert_eq!(launched.load(Ordering::SeqCst), 1);

    // 3. Submit L0 handoff -> queues unified approval
    let approval = call(
        &tools,
        "super_agent_handoff",
        json!({
            "workerId": worker_id,
            "summary": "Implemented MCP bridge cleanly",
            "outcome": "succeeded"
        }),
    );
    assert_eq!(approval["status"], json!("pending"));
    assert_eq!(launched.load(Ordering::SeqCst), 1);

    // 4. Track 2 cooldown distillation + Chief memory search
    let distilled = call(
        &tools,
        "super_agent_distill_cooldown",
        json!({
            "assistantId": "hakimi",
            "sessionId": "mcp-s1",
            "watermarkSeq": 5,
            "signals": [{
                "category": "decision",
                "title": "Chief harness policy",
                "summary": "Chief can run on Antigravity and dispatch any ACP harness through Flint MCP"
            }]
        }),
    );
    assert_eq!(distilled["skippedNoop"], json!(false));

    let found = call(
        &tools,
        "super_agent_chief_search",
        json!({ "query": "Chief harness policy", "limit": 5 }),
    );
    assert_eq!(found["hits"].as_array().map(Vec::len), Some(1));

    // 5. Overview & Patrol
    let overview = call(&tools, "super_agent_overview", json!({}));
    assert_eq!(
        overview["pendingApprovals"].as_array().map(Vec::len),
        Some(1)
    );
    let patrol = call(&tools, "super_agent_patrol", json!({}));
    assert!(patrol["surfacedAlerts"].is_array());
}

#[cfg(feature = "flint-memory2")]
#[test]
fn dispatch_uses_only_host_source_and_never_leaks_it_to_next_call() {
    use super::super_agent_bridge::with_delivery_source;
    use flint_memory2::engine::InMemorySecretStore;
    use flint_super_agent::{ChiefDeliveryTarget, ChiefMemoryBridge, LedgerOnlyMergeExecutor, SuperAgentCoordinator, SuperAgentStore};
    let dir = tempfile::tempdir().unwrap();
    let store = SuperAgentStore::at(dir.path().join("sa.db"));
    let memory = ChiefMemoryBridge::new(store.clone(), dir.path().join("chief"), Arc::new(InMemorySecretStore::new()));
    let (tx, rx) = std::sync::mpsc::channel();
    let coord = SuperAgentCoordinator::new(store, memory, Arc::new(LedgerOnlyMergeExecutor))
        .with_delegation_launch_hook(Arc::new(move |_, _, mandate| tx.send(mandate.chief_delivery).unwrap()));
    let backend = super::SuperAgentMcpBackend::from_coordinator(coord);
    let dispatch = || super::SuperAgentBackend::super_agent_dispatch(&backend, json!({
        "callerTier": "chief", "title": "fixture", "leadAssistantId": "lead",
        "callerSessionId": "forged", "chiefSessionId": "forged",
        "chiefDelivery": {"sessionId": "forged", "workspaceId": "forged"}
    })).unwrap();
    let source = ChiefDeliveryTarget { session_id: "trusted".into(), workspace_id: "owner".into() };
    with_delivery_source(Some(source.clone()), dispatch);
    assert_eq!(rx.try_recv().unwrap(), Some(source));
    dispatch();
    assert_eq!(rx.try_recv().unwrap(), None);
}

#[cfg(feature = "flint-memory2")]
#[test]
fn super_agent_dismiss_alert_and_cancel_mission_mcp_tools() {
    use super::SuperAgentMcpBackend;
    use flint_memory2::engine::InMemorySecretStore;
    use flint_super_agent::types::{
        now_rfc3339, ActiveThreadEntry, ActiveThreadStatus, AgentTier, DelegationBinding,
        DelegationStatus, DispatchMissionRequest, MissionStatus, ProactiveAlert,
        ProactiveAlertKind, ProactiveAlertStatus,
    };
    use flint_super_agent::{
        ChiefMemoryBridge, LedgerOnlyMergeExecutor, SuperAgentCoordinator, SuperAgentStore,
        SUPER_AGENT_UPDATED_EVENT,
    };
    use std::sync::Mutex;

    let dir = tempfile::tempdir().expect("super-agent dismiss/cancel tempdir");
    let store = SuperAgentStore::at(dir.path().join("sa.db"));
    let memory = ChiefMemoryBridge::new(
        store.clone(),
        dir.path().join("chief"),
        Arc::new(InMemorySecretStore::new()),
    );
    let coord =
        SuperAgentCoordinator::new(store.clone(), memory, Arc::new(LedgerOnlyMergeExecutor))
            .with_delegation_launch_hook(Arc::new(|_, _, _| {}));

    let emitted_events: Arc<Mutex<Vec<&'static str>>> = Arc::new(Mutex::new(Vec::new()));
    let stopped_workers: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let events_ref = Arc::clone(&emitted_events);
    let stopped_ref = Arc::clone(&stopped_workers);

    let bridge = Arc::new(
        SuperAgentMcpBackend::from_coordinator(coord.clone())
            .with_state_changed_hook(Arc::new(move |event, _payload| {
                events_ref.lock().unwrap().push(event);
            }))
            .with_worker_stop_hook(Arc::new(move |ids| {
                stopped_ref.lock().unwrap().extend(ids);
            })),
    );
    let tools = tools().with_super_agent(bridge);

    // --- Part 1: super_agent_dismiss_alert validation & single/batch behavior ---
    assert!(tools
        .call_tool("super_agent_dismiss_alert", &json!({}))
        .is_err());
    assert!(tools
        .call_tool(
            "super_agent_dismiss_alert",
            &json!({ "alertId": "alt_x", "dismissAll": true })
        )
        .is_err());
    assert!(tools
        .call_tool(
            "super_agent_dismiss_alert",
            &json!({ "alertId": "alt_x", "kind": "stalled_worker" })
        )
        .is_err());
    assert!(tools
        .call_tool(
            "super_agent_dismiss_alert",
            &json!({ "alertId": "alt_missing" })
        )
        .is_err());

    let idle_dir = dir.path().join("idle-conflict");
    std::fs::create_dir_all(&idle_dir).unwrap();
    let idle_dir_str = idle_dir.to_string_lossy().into_owned();
    let norm_dir = idle_dir_str
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string();
    let dir_key = if cfg!(windows) {
        norm_dir.to_ascii_lowercase()
    } else {
        norm_dir
    };
    let conflict_thread_id = format!(
        "thr_dir_conflict_{}",
        flint_memory2::text::short_hash(&dir_key, 12)
    );
    store
        .upsert_active_thread(&ActiveThreadEntry {
            id: conflict_thread_id.clone(),
            title: "Idle conflict".into(),
            assistant_ids: vec!["a".into(), "b".into()],
            item_ids: vec![],
            status: ActiveThreadStatus::Conflict,
            conflict_note: Some("Stale".into()),
            updated_at: now_rfc3339(),
        })
        .unwrap();

    for (id, kind, dedup, draft) in [
        (
            "alt_conflict_1",
            ProactiveAlertKind::CrossAssistantConflict,
            format!("dir_conflict:{dir_key}:a+b"),
            Some(json!({ "action": "align_scope", "path": idle_dir_str })),
        ),
        (
            "alt_stalled_1",
            ProactiveAlertKind::StalledWorker,
            "stalled_delegation:del_1".to_string(),
            None,
        ),
        (
            "alt_suggest_1",
            ProactiveAlertKind::CrossDomainSuggestion,
            "suggest:1".to_string(),
            None,
        ),
    ] {
        store
            .upsert_proactive_alert(&ProactiveAlert {
                id: id.into(),
                kind,
                dedup_key: dedup,
                severity: "warning".into(),
                title: id.into(),
                summary: "test".into(),
                related_assistant_ids: vec!["a".into()],
                related_item_ids: vec![],
                requires_user_approval: false,
                draft_action: draft,
                status: ProactiveAlertStatus::Active,
                created_at: now_rfc3339(),
                cooldown_until: "2099-01-01T00:00:00.000Z".into(),
            })
            .unwrap();
    }

    // 1a. Single dismiss on idle conflict alert -> resolves conflict thread + broadcasts update
    let dismissed_one = call(
        &tools,
        "super_agent_dismiss_alert",
        json!({ "alertId": "alt_conflict_1" }),
    );
    assert_eq!(dismissed_one["dismissedCount"], json!(1));
    assert_eq!(dismissed_one["resolvedConflictThreads"], json!(1));
    assert_eq!(dismissed_one["activeAlertCount"], json!(2));
    assert!(store
        .list_active_threads(false)
        .unwrap()
        .iter()
        .all(|t| t.id != conflict_thread_id));
    assert!(emitted_events
        .lock()
        .unwrap()
        .contains(&SUPER_AGENT_UPDATED_EVENT));

    // 1b. Filtered batch dismiss (only stalled_worker)
    let dismissed_stalled = call(
        &tools,
        "super_agent_dismiss_alert",
        json!({ "dismissAll": true, "kind": "stalled_worker" }),
    );
    assert_eq!(dismissed_stalled["dismissedCount"], json!(1));
    assert_eq!(dismissed_stalled["activeAlertCount"], json!(1));
    assert_eq!(
        dismissed_stalled["activeAlerts"][0]["id"],
        json!("alt_suggest_1")
    );

    // 1c. Unfiltered batch dismiss clears the rest
    let dismissed_rest = call(
        &tools,
        "super_agent_dismiss_alert",
        json!({ "dismissAll": true }),
    );
    assert_eq!(dismissed_rest["dismissedCount"], json!(1));
    assert_eq!(dismissed_rest["activeAlertCount"], json!(0));
    assert_eq!(dismissed_rest["activeAlerts"], json!([]));

    // --- Part 2: super_agent_cancel_mission validation, single cancel & clearInterrupted ---
    assert!(tools
        .call_tool("super_agent_cancel_mission", &json!({}))
        .is_err());
    assert!(tools
        .call_tool(
            "super_agent_cancel_mission",
            &json!({ "missionId": "msn_1", "clearInterrupted": true })
        )
        .is_err());
    assert!(tools
        .call_tool(
            "super_agent_cancel_mission",
            &json!({ "missionId": "msn_missing" })
        )
        .is_err());

    // Create 4 missions:
    // - m_int_1 (interrupted)
    // - m_int_2 (interrupted)
    // - m_run_target (running) -> m_downstream (planned, depends on m_run_target)
    // - m_run_keep (running, unrelated - MUST NOT be touched!)
    let m_int_1 = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-1".into(),
            title: "Interrupted 1".into(),
            ..Default::default()
        })
        .unwrap();
    let m_int_2 = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-2".into(),
            title: "Interrupted 2".into(),
            ..Default::default()
        })
        .unwrap();
    assert!(coord
        .transition_delegation(
            &m_int_1.delegation.as_ref().unwrap().delegation_id,
            DelegationStatus::Interrupted,
            Some("host restarted"),
        )
        .unwrap());
    assert!(coord
        .transition_delegation(
            &m_int_2.delegation.as_ref().unwrap().delegation_id,
            DelegationStatus::Interrupted,
            Some("host restarted"),
        )
        .unwrap());
    assert_eq!(
        store
            .get_mission(&m_int_1.mission.id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Interrupted
    );
    assert_eq!(
        store
            .get_mission(&m_int_2.mission.id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Interrupted
    );

    let m_run_target = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-3".into(),
            title: "Running target".into(),
            ..Default::default()
        })
        .unwrap();
    let target_del_id = m_run_target
        .delegation
        .as_ref()
        .unwrap()
        .delegation_id
        .clone();
    let m_downstream = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-4".into(),
            title: "Queued downstream".into(),
            depends_on_mission_ids: vec![m_run_target.mission.id.clone()],
            ..Default::default()
        })
        .unwrap();
    let m_run_keep = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-5".into(),
            title: "Unrelated running task".into(),
            ..Default::default()
        })
        .unwrap();
    let m_done = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-6".into(),
            title: "Already completed task".into(),
            ..Default::default()
        })
        .unwrap();
    let done_del_id = m_done.delegation.as_ref().unwrap().delegation_id.clone();
    assert!(store
        .bind_delegation(
            &done_del_id,
            DelegationBinding {
                target_workspace_id: "ws-6",
                project_workspace_id: None,
                session_id: "sess-6",
                turn_id: "turn-6",
                engine: "Standard",
                reused_session: false,
            },
        )
        .unwrap());
    assert!(coord
        .transition_delegation(&done_del_id, DelegationStatus::Completed, Some("all good"))
        .unwrap());

    // Cannot cancel an already completed mission
    assert!(tools
        .call_tool(
            "super_agent_cancel_mission",
            &json!({ "missionId": m_done.mission.id })
        )
        .is_err());

    // 2a. Batch clearInterrupted=true closes ONLY the 2 interrupted missions; running tasks stay intact
    let cleared = call(
        &tools,
        "super_agent_cancel_mission",
        json!({ "clearInterrupted": true, "reason": "Archive stale interrupted runs" }),
    );
    assert_eq!(cleared["cancelledCount"], json!(2));
    assert_eq!(cleared["remainingInterruptedMissions"], json!(0));
    assert_eq!(
        store
            .get_mission(&m_int_1.mission.id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Cancelled
    );
    assert_eq!(
        store
            .get_mission(&m_int_2.mission.id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Cancelled
    );
    assert_eq!(
        store
            .get_mission(&m_run_target.mission.id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Running
    );
    assert_eq!(
        store
            .get_mission(&m_run_keep.mission.id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Running
    );
    assert_eq!(
        store
            .get_mission(&m_downstream.mission.id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Planned
    );

    // 2b. Single cancel on m_run_target cascades to m_downstream, stops runtime, and spares m_run_keep
    stopped_workers.lock().unwrap().clear();
    let cancelled_one = call(
        &tools,
        "super_agent_cancel_mission",
        json!({ "missionId": m_run_target.mission.id, "reason": "Superseded by new plan" }),
    );
    assert_eq!(cancelled_one["cancelledCount"], json!(2));
    assert_eq!(
        cancelled_one["cascadedDownstreamMissionIds"],
        json!([m_downstream.mission.id])
    );
    assert!(stopped_workers.lock().unwrap().contains(&target_del_id));
    assert_eq!(
        store
            .get_mission(&m_run_target.mission.id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Cancelled
    );
    assert_eq!(
        store
            .get_mission(&m_downstream.mission.id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Cancelled
    );
    assert_eq!(
        store
            .get_delegation(&target_del_id)
            .unwrap()
            .unwrap()
            .last_report
            .as_deref(),
        Some("Superseded by new plan")
    );
    // Unrelated running task must remain completely untouched!
    assert_eq!(
        store
            .get_mission(&m_run_keep.mission.id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Running
    );
}

#[test]
fn background_job_tools_validate_and_dispatch_through_mcp_surface() {
    struct FakeJobs;
    impl crate::BackgroundJobBackend for FakeJobs {
        fn job_start(&self, arguments: Value) -> Result<Value, McpToolError> {
            Ok(json!({
                "id": "job-test1",
                "sessionId": arguments["sessionId"],
                "title": arguments["title"],
                "workspacePath": arguments["workspacePath"],
                "shell": arguments["shell"],
                "status": "running",
            }))
        }
        fn job_status(&self, arguments: Value) -> Result<Value, McpToolError> {
            Ok(json!({
                "id": arguments["jobId"],
                "status": "running",
                "tailLines": ["compiling..."],
            }))
        }
        fn job_list(&self, _arguments: Value) -> Result<Value, McpToolError> {
            Ok(json!([{ "id": "job-test1", "status": "running" }]))
        }
        fn job_cancel(&self, arguments: Value) -> Result<Value, McpToolError> {
            Ok(json!({ "id": arguments["jobId"], "status": "cancelled" }))
        }
    }

    let tools = tools()
        .with_background_jobs(Arc::new(FakeJobs))
        .with_default_workspace_root("/tmp/ws");

    let names: Vec<String> = tools.list_tools().into_iter().map(|t| t.name).collect();
    for expected in ["job_start", "job_status", "job_list", "job_cancel"] {
        assert!(names.iter().any(|n| n == expected), "missing {expected}");
    }

    let missing = call_error(&tools, "job_start", json!({ "title": "Build" }));
    assert_eq!(missing.code, error_code::INVALID_PARAMS);

    let started = call(
        &tools,
        "job_start",
        json!({
            "sessionId": "sess-1",
            "title": "Remote build",
            "command": "python build.py --stage",
            "onCompletePrompt": "report build result"
        }),
    );
    assert_eq!(started["id"], json!("job-test1"));
    assert_eq!(started["workspacePath"], json!("/tmp/ws"));

    let bash_started = call(
        &tools,
        "job_start",
        json!({
            "sessionId": "sess-1",
            "title": "Remote bash gate",
            "command": "echo ok && true",
            "shell": "bash"
        }),
    );
    assert_eq!(bash_started["shell"], json!("bash"));

    let invalid_shell = call_error(
        &tools,
        "job_start",
        json!({
            "sessionId": "sess-1",
            "title": "Bad shell",
            "command": "echo hi",
            "shell": "zsh"
        }),
    );
    assert_eq!(invalid_shell.code, error_code::INVALID_PARAMS);

    let status = call(
        &tools,
        "job_status",
        json!({ "jobId": "job-test1", "tailLines": 20 }),
    );
    assert_eq!(status["tailLines"][0], json!("compiling..."));

    let list = call(&tools, "job_list", json!({ "sessionId": "sess-1" }));
    assert_eq!(list.as_array().map(Vec::len), Some(1));

    let cancelled = call(&tools, "job_cancel", json!({ "jobId": "job-test1" }));
    assert_eq!(cancelled["status"], json!("cancelled"));
}

#[test]
fn fingerprint_browser_tools_validate_and_dispatch_through_mcp_surface() {
    struct FakeFingerprintBrowser;
    impl crate::FingerprintBrowserBackend for FakeFingerprintBrowser {
        fn fingerprint_browser_status(&self, _arguments: Value) -> Result<Value, McpToolError> {
            Ok(json!({ "installed": true, "enabled": true, "slipwingInjected": true }))
        }
        fn fingerprint_browser_list_profiles(
            &self,
            _arguments: Value,
        ) -> Result<Value, McpToolError> {
            Ok(json!([{ "id": "agent-default", "seed": 42019 }]))
        }
        fn fingerprint_browser_launch(&self, arguments: Value) -> Result<Value, McpToolError> {
            Ok(json!({
                "profileId": arguments.get("profileId").and_then(Value::as_str).unwrap_or("agent-default"),
                "mode": arguments.get("mode").and_then(Value::as_str).unwrap_or("cdp"),
                "cdpUrl": "http://127.0.0.1:9333",
            }))
        }
        fn fingerprint_browser_stop(&self, arguments: Value) -> Result<Value, McpToolError> {
            Ok(json!({ "profileId": arguments["profileId"], "stopped": true }))
        }
    }

    let tools = tools().with_fingerprint_browser(Arc::new(FakeFingerprintBrowser));
    let names: Vec<String> = tools.list_tools().into_iter().map(|t| t.name).collect();
    for expected in [
        "fingerprint_browser_status",
        "fingerprint_browser_list_profiles",
        "fingerprint_browser_launch",
        "fingerprint_browser_stop",
    ] {
        assert!(names.iter().any(|n| n == expected), "missing {expected}");
    }

    let bad_mode = call_error(
        &tools,
        "fingerprint_browser_launch",
        json!({ "mode": "invalid" }),
    );
    assert_eq!(bad_mode.code, error_code::INVALID_PARAMS);

    let launched = call(
        &tools,
        "fingerprint_browser_launch",
        json!({ "profileId": "acct-a", "mode": "cdp", "headed": false }),
    );
    assert_eq!(launched["profileId"], json!("acct-a"));
    assert_eq!(launched["cdpUrl"], json!("http://127.0.0.1:9333"));

    let stopped = call(
        &tools,
        "fingerprint_browser_stop",
        json!({ "profileId": "acct-a" }),
    );
    assert_eq!(stopped["stopped"], json!(true));
}

#[test]
fn fingerprint_browser_launch_accepts_optional_engine_field() {
    struct EchoFingerprintBrowser;
    impl crate::FingerprintBrowserBackend for EchoFingerprintBrowser {
        fn fingerprint_browser_status(&self, _arguments: Value) -> Result<Value, McpToolError> {
            Ok(json!({}))
        }
        fn fingerprint_browser_list_profiles(
            &self,
            _arguments: Value,
        ) -> Result<Value, McpToolError> {
            Ok(json!([]))
        }
        fn fingerprint_browser_launch(&self, arguments: Value) -> Result<Value, McpToolError> {
            Ok(json!({ "echo": arguments }))
        }
        fn fingerprint_browser_stop(&self, arguments: Value) -> Result<Value, McpToolError> {
            Ok(json!({ "profileId": arguments["profileId"], "stopped": true }))
        }
    }

    let tools = tools().with_fingerprint_browser(Arc::new(EchoFingerprintBrowser));

    // The optional engine, automation mode alias, and connectSlipwing fields pass through untouched.
    let launched = call(
        &tools,
        "fingerprint_browser_launch",
        json!({
            "profileId": "acct-a",
            "mode": "automation",
            "engine": "camoufox",
            "connectSlipwing": false
        }),
    );
    assert_eq!(launched["echo"]["mode"], json!("automation"));
    assert_eq!(launched["echo"]["engine"], json!("camoufox"));
    assert_eq!(launched["echo"]["connectSlipwing"], json!(false));

    // A call without the engine field stays valid, so older callers are unaffected.
    let plain = call(&tools, "fingerprint_browser_launch", json!({ "profileId": "acct-a" }));
    assert!(plain["echo"].get("engine").is_none());

    // An unknown engine is refused on the tool surface itself.
    let bad_engine = call_error(
        &tools,
        "fingerprint_browser_launch",
        json!({ "profileId": "acct-a", "engine": "weird" }),
    );
    assert_eq!(bad_engine.code, error_code::INVALID_PARAMS);
}

#[test]
fn weixin_tools_validate_and_dispatch_through_mcp_surface() {
    struct FakeWeixin;
    impl super::WeixinBackend for FakeWeixin {
        fn wechat_send_message(&self, arguments: Value) -> Result<Value, McpToolError> {
            Ok(json!({ "sent": true, "text": arguments["text"] }))
        }
        fn wechat_send_file(&self, arguments: Value) -> Result<Value, McpToolError> {
            Ok(json!({
                "sent": true,
                "path": arguments["path"],
                "caption": arguments.get("caption").cloned().unwrap_or(Value::Null),
            }))
        }
    }

    let tools = tools().with_weixin(Arc::new(FakeWeixin));
    let names: Vec<String> = tools.list_tools().into_iter().map(|t| t.name).collect();
    assert!(names.contains(&"wechat_send_message".to_string()));
    assert!(names.contains(&"wechat_send_file".to_string()));

    let sent = call(
        &tools,
        "wechat_send_message",
        json!({ "text": "构建已全部跑绿" }),
    );
    assert_eq!(sent["sent"], json!(true));
    assert_eq!(sent["text"], json!("构建已全部跑绿"));

    let file = call(
        &tools,
        "wechat_send_file",
        json!({ "path": "/tmp/report.pdf", "caption": "这是最新报告" }),
    );
    assert_eq!(file["sent"], json!(true));
    assert_eq!(file["path"], json!("/tmp/report.pdf"));
    assert_eq!(file["caption"], json!("这是最新报告"));

    let empty_text = call_error(&tools, "wechat_send_message", json!({ "text": "" }));
    assert_eq!(empty_text.code, error_code::INVALID_PARAMS);

    let missing_path = call_error(&tools, "wechat_send_file", json!({ "caption": "only" }));
    assert_eq!(missing_path.code, error_code::INVALID_PARAMS);
}

#[cfg(feature = "flint-memory2")]
#[test]
fn super_agent_propose_workflow_mcp_tool_pushes_editable_draft_and_emits_update() {
    use super::SuperAgentMcpBackend;
    use flint_memory2::engine::InMemorySecretStore;
    use flint_super_agent::{
        ChiefMemoryBridge, LedgerOnlyMergeExecutor, SuperAgentCoordinator, SuperAgentStore,
        SUPER_AGENT_UPDATED_EVENT,
    };
    use std::sync::Mutex;

    let dir = tempfile::tempdir().expect("propose workflow tempdir");
    let store = SuperAgentStore::at(dir.path().join("sa.db"));
    let memory = ChiefMemoryBridge::new(
        store.clone(),
        dir.path().join("chief"),
        Arc::new(InMemorySecretStore::new()),
    );
    let coord =
        SuperAgentCoordinator::new(store.clone(), memory, Arc::new(LedgerOnlyMergeExecutor));
    let emitted: Arc<Mutex<Vec<&'static str>>> = Arc::new(Mutex::new(Vec::new()));
    let emitted_ref = Arc::clone(&emitted);
    let bridge = Arc::new(
        SuperAgentMcpBackend::from_coordinator(coord.clone()).with_state_changed_hook(Arc::new(
            move |event, _payload| {
                emitted_ref.lock().unwrap().push(event);
            },
        )),
    );
    let tools = tools().with_super_agent(bridge);

    assert!(tools
        .list_tools()
        .iter()
        .any(|t| t.name == "super_agent_propose_workflow"));

    // Rejects cyclic blueprint with INVALID_PARAMS.
    let err = call_error(
        &tools,
        "super_agent_propose_workflow",
        json!({
            "title": "Bad cycle",
            "steps": [
                { "id": "a", "title": "A", "leadAssistantId": "ast-1", "dependsOnStepIds": ["b"] },
                { "id": "b", "title": "B", "leadAssistantId": "ast-2", "dependsOnStepIds": ["a"] }
            ]
        }),
    );
    assert_eq!(err.code, error_code::INVALID_PARAMS);

    // Accepts valid multi-step DAG and marks source="chief".
    let proposed = call(
        &tools,
        "super_agent_propose_workflow",
        json!({
            "title": "Search overhaul plan",
            "summary": "Audit then fix then verify",
            "steps": [
                { "id": "s1", "title": "Audit", "leadAssistantId": "ast-1", "readonly": true },
                { "id": "s2", "title": "Implement", "leadAssistantId": "ast-2", "dependsOnStepIds": ["s1"] }
            ]
        }),
    );
    assert_eq!(proposed["source"], json!("chief"));
    assert_eq!(proposed["status"], json!("draft"));
    assert_eq!(proposed["steps"].as_array().map(Vec::len), Some(2));
    assert!(emitted.lock().unwrap().contains(&SUPER_AGENT_UPDATED_EVENT));

    let overview = call(&tools, "super_agent_overview", json!({}));
    assert_eq!(overview["workflowDrafts"].as_array().map(Vec::len), Some(1));

    // Verify super_agent_list_sessions is exposed and dispatches cleanly when wired.
    assert!(tools
        .list_tools()
        .iter()
        .any(|t| t.name == "super_agent_list_sessions"));
    let tools_with_sessions = self::tools().with_super_agent(Arc::new(
        SuperAgentMcpBackend::from_coordinator(coord.clone()).with_assistant_session_lister(Arc::new(
            |req| {
                Ok(flint_super_agent::ListAssistantSessionsResponse {
                    assistant_id: req.assistant_id,
                    workspace_id: "ws-relay".into(),
                    sessions: vec![flint_super_agent::AssistantSessionSummary {
                        session_id: "sess-relay-42".into(),
                        title: "更新中转站".into(),
                        assistant_id: "ast-1".into(),
                        workspace_id: "ws-relay".into(),
                        agent_type: "Standard".into(),
                        model_name: "gpt-6".into(),
                        status: "active".into(),
                        turn_count: 14,
                        message_count: 42,
                        last_active_at: 1_796_500_000_000,
                        last_turn_status: Some("completed".into()),
                    }],
                })
            },
        )),
    ));
    let listed = call(
        &tools_with_sessions,
        "super_agent_list_sessions",
        json!({ "assistantId": "ast-1", "query": "中转站", "limit": 5 }),
    );
    assert_eq!(listed["sessions"][0]["sessionId"], json!("sess-relay-42"));
    assert_eq!(listed["sessions"][0]["title"], json!("更新中转站"));

    // Verify super_agent_archive_sessions is exposed and dispatches cleanly when wired.
    assert!(tools
        .list_tools()
        .iter()
        .any(|t| t.name == "super_agent_archive_sessions"));
    let tools_with_archive = self::tools().with_super_agent(Arc::new(
        SuperAgentMcpBackend::from_coordinator(coord.clone()).with_assistant_session_archiver(
            Arc::new(|args| {
                assert_eq!(args["assistantId"], json!("ast-1"));
                assert_eq!(args["preset"], json!("completed_delegations"));
                Ok(json!({
                    "action": "archive",
                    "assistantId": "ast-1",
                    "archivedCount": 2,
                    "archivedIds": ["flint-delegation-1", "flint-delegation-2"],
                    "skippedActive": ["flint-delegation-3"],
                    "skippedMissing": [],
                    "hasMore": false
                }))
            }),
        ),
    ));
    let archived_call = tools_with_archive
        .call_tool(
            "super_agent_archive_sessions",
            &json!({ "assistantId": "ast-1", "preset": "completed_delegations" }),
        )
        .expect("super_agent_archive_sessions call");
    assert!(
        archived_call.mutates,
        "super_agent_archive_sessions must be classified as a state-mutating write tool"
    );
    assert_eq!(archived_call.value["archivedCount"], json!(2));
    assert_eq!(
        archived_call.value["skippedActive"],
        json!(["flint-delegation-3"])
    );
    // Mutual exclusion and raw empty/blank sessionIds validation (P2-4).
    assert!(tools_with_archive
        .call_tool(
            "super_agent_archive_sessions",
            &json!({ "assistantId": "ast-1", "sessionIds": [], "preset": "completed_delegations" }),
        )
        .is_err());
    assert!(tools_with_archive
        .call_tool(
            "super_agent_archive_sessions",
            &json!({ "assistantId": "ast-1", "sessionIds": [] }),
        )
        .is_err());
    assert!(tools_with_archive
        .call_tool(
            "super_agent_archive_sessions",
            &json!({ "assistantId": "ast-1", "sessionIds": ["   "] }),
        )
        .is_err());

    // Verify dispatch request normalizer runs before coordinator dispatch_mission.
    let git = flint_host_paths::create_command("git")
        .args(["init", "--quiet"])
        .current_dir(dir.path())
        .output()
        .expect("run git init");
    assert!(git.status.success());
    let resolved_project_dir = dir.path().to_string_lossy().to_string();
    let resolved_project_dir_for_hook = resolved_project_dir.clone();
    let tools_with_normalizer = self::tools().with_super_agent(Arc::new(
        SuperAgentMcpBackend::from_coordinator(coord)
        .with_dispatch_request_normalizer(Arc::new(move |mut req| {
            req.lead_assistant_id = "canonical-assistant-id".to_string();
            req.workspace_path = Some(resolved_project_dir_for_hook.clone());
            Ok(req)
        })),
    ));
    let normalized = call(
        &tools_with_normalizer,
        "super_agent_dispatch",
        json!({
            "callerTier": "assistant",
            "leadAssistantId": "小魔",
            "projectWorkspaceId": "ws-proj-1",
            "title": "Normalized dispatch",
            "kind": "squad",
            "templateIds": ["researcher"],
            "summary": "Verify MCP dispatch normalizer",
            "doneMeans": "Mission records canonical assistant and project path"
        }),
    );
    assert_eq!(
        normalized["mission"]["leadAssistantId"],
        json!("canonical-assistant-id")
    );
    assert_eq!(
        normalized["mission"]["workspacePath"],
        json!(resolved_project_dir)
    );

    // Verify native reasoningEffort, serviceTier, fastMode, and presetId are advertised
    // on both super_agent_dispatch and super_agent_propose_workflow schemas and round-trip.
    let defs = tools_with_normalizer.list_tools();
    let dispatch_def = defs
        .iter()
        .find(|d| d.name == "super_agent_dispatch")
        .expect("super_agent_dispatch tool definition");
    let dispatch_props = dispatch_def.input_schema["properties"]
        .as_object()
        .expect("dispatch properties");
    for key in ["reasoningEffort", "serviceTier", "fastMode", "presetId"] {
        assert!(
            dispatch_props.contains_key(key),
            "super_agent_dispatch missing schema property {key}"
        );
    }

    let workflow_def = defs
        .iter()
        .find(|d| d.name == "super_agent_propose_workflow")
        .expect("super_agent_propose_workflow tool definition");
    let step_props = workflow_def.input_schema["properties"]["steps"]["items"]["properties"]
        .as_object()
        .expect("workflow step properties");
    for key in ["reasoningEffort", "serviceTier", "fastMode", "presetId"] {
        assert!(
            step_props.contains_key(key),
            "super_agent_propose_workflow step missing schema property {key}"
        );
    }

    let with_overrides = call(
        &tools_with_normalizer,
        "super_agent_dispatch",
        json!({
            "callerTier": "assistant",
            "leadAssistantId": "小熊",
            "title": "Dispatch with max reasoning and ultra fast",
            "kind": "solo",
            "templateIds": ["researcher"],
            "modelId": "gpt-6.2-astra-2",
            "reasoningEffort": "max",
            "serviceTier": "ultra_fast",
            "fastMode": true,
            "presetId": "freehand"
        }),
    );
    let mandate = &with_overrides["workers"][0]["mandate"];
    assert_eq!(mandate["modelId"], json!("gpt-6.2-astra-2"));
    assert_eq!(mandate["reasoningEffort"], json!("max"));
    assert_eq!(mandate["serviceTier"], json!("priority"));
    assert_eq!(mandate["fastMode"], json!(true));
    assert_eq!(mandate["presetId"], json!("freehand"));
}

// ---------------------------------------------------------------------------
// Collab Room relay primitives (Phase 2, Lane 3)
// ---------------------------------------------------------------------------

use super::primitives::{
    CollabHandoffRequest, CollabItemAction, CollabItemUpdateRequest, CollabMention,
    CollabPostRequest, CollabPublishArtifactRequest, CollabReadFeedRequest,
    CollabYieldToHumanRequest,
};

/// Backend that records collab calls and answers with canned responses; every
/// non-collab family is unreachable in these tests.
struct CollabOnlyBackend {
    calls: Mutex<Vec<(String, Value)>>,
}

impl CollabOnlyBackend {
    fn record(&self, tool: &str, value: Value) {
        self.calls
            .lock()
            .expect("collab calls lock")
            .push((tool.to_string(), value));
    }

    fn recorded(&self, tool: &str) -> Option<Value> {
        self.calls
            .lock()
            .expect("collab calls lock")
            .iter()
            .find(|(name, _)| name == tool)
            .map(|(_, value)| value.clone())
    }
}

impl OrchestrationBackend for CollabOnlyBackend {
    fn worker_start(&self, _: WorkerStartRequest) -> Result<WorkerView, McpToolError> {
        unreachable!("worker_start is not exercised by collab tests")
    }
    fn worker_send(&self, _: WorkerSendRequest) -> Result<WorkerView, McpToolError> {
        unreachable!("worker_send is not exercised by collab tests")
    }
    fn worker_list(&self, _: WorkerListFilter) -> Result<Vec<WorkerView>, McpToolError> {
        unreachable!("worker_list is not exercised by collab tests")
    }
    fn worker_read(&self, _: WorkerReadRequest) -> Result<WorkerReadResponse, McpToolError> {
        unreachable!("worker_read is not exercised by collab tests")
    }
    fn worker_stop(&self, _: WorkerStopRequest) -> Result<WorkerView, McpToolError> {
        unreachable!("worker_stop is not exercised by collab tests")
    }
    fn item_add(&self, _: ItemAddRequest) -> Result<ItemView, McpToolError> {
        unreachable!("item_add is not exercised by collab tests")
    }
    fn item_show(&self, _: ItemKey) -> Result<ItemDetailView, McpToolError> {
        unreachable!("item_show is not exercised by collab tests")
    }
    fn item_list(&self, _: ItemListFilter) -> Result<Vec<ItemSummary>, McpToolError> {
        unreachable!("item_list is not exercised by collab tests")
    }
    fn item_comment(&self, _: ItemCommentRequest) -> Result<ItemEventView, McpToolError> {
        unreachable!("item_comment is not exercised by collab tests")
    }
    fn item_set(&self, _: ItemSetRequest) -> Result<ItemView, McpToolError> {
        unreachable!("item_set is not exercised by collab tests")
    }
    fn item_done(&self, _: ItemCloseRequest) -> Result<ItemView, McpToolError> {
        unreachable!("item_done is not exercised by collab tests")
    }
    fn item_cancel(&self, _: ItemCloseRequest) -> Result<ItemView, McpToolError> {
        unreachable!("item_cancel is not exercised by collab tests")
    }
    fn new_chat(&self, _: NewChatRequest) -> Result<NewChatResponse, McpToolError> {
        unreachable!("new_chat is not exercised by collab tests")
    }
    fn board_post(&self, _: BoardPostRequest) -> Result<BoardPostResponse, McpToolError> {
        unreachable!("board_post is not exercised by collab tests")
    }

    fn collab_read_feed(&self, request: CollabReadFeedRequest) -> Result<Value, McpToolError> {
        self.record(
            "collab_read_feed",
            serde_json::to_value(&request).expect("serialize request"),
        );
        Ok(json!({ "roomId": request.room_id, "events": [], "truncated": false }))
    }

    fn collab_post(&self, request: CollabPostRequest) -> Result<Value, McpToolError> {
        self.record(
            "collab_post",
            serde_json::to_value(&request).expect("serialize request"),
        );
        Ok(json!({ "eventId": "ev-new", "kind": "chat.message" }))
    }

    fn collab_item_update(&self, request: CollabItemUpdateRequest) -> Result<Value, McpToolError> {
        self.record(
            "collab_item_update",
            serde_json::to_value(&request).expect("serialize request"),
        );
        Ok(json!({ "itemId": request.item_id, "status": request.status }))
    }

    fn collab_publish_artifact(
        &self,
        request: CollabPublishArtifactRequest,
    ) -> Result<Value, McpToolError> {
        self.record(
            "collab_publish_artifact",
            serde_json::to_value(&request).expect("serialize request"),
        );
        Ok(json!({ "eventId": "ev-art", "summary": request.summary }))
    }

    fn collab_handoff(&self, request: CollabHandoffRequest) -> Result<Value, McpToolError> {
        self.record(
            "collab_handoff",
            serde_json::to_value(&request).expect("serialize request"),
        );
        Ok(json!({ "handoffId": "ho-1", "targetAgentId": request.target_agent_id }))
    }

    fn collab_yield_to_human(
        &self,
        request: CollabYieldToHumanRequest,
    ) -> Result<Value, McpToolError> {
        self.record(
            "collab_yield_to_human",
            serde_json::to_value(&request).expect("serialize request"),
        );
        Ok(json!({ "roomId": request.room_id, "pausedAutopilot": false }))
    }
}

fn collab_call<B: OrchestrationBackend>(
    tools: &FlintOrchestrationTools<B>,
    name: &str,
    arguments: Value,
) -> Result<Value, McpToolError> {
    let content = tools.call_tool(name, &arguments)?.into_content();
    let text = content["content"][0]["text"].as_str().unwrap_or("null");
    serde_json::from_str(text)
        .map_err(|err| McpToolError::internal(format!("malformed tool response: {err}")))
}

#[test]
fn collab_tools_are_registered_and_fail_unavailable_without_backend_support() {
    let tools = FlintOrchestrationTools::new(FakeBackend::default());
    let names: Vec<String> = tools
        .list_tools()
        .into_iter()
        .map(|tool| tool.name)
        .collect();
    for name in [
        "collab_read_feed",
        "collab_post",
        "collab_item_update",
        "collab_publish_artifact",
        "collab_handoff",
        "collab_yield_to_human",
    ] {
        assert!(names.iter().any(|registered| registered == name), "missing {name}");
    }
    let unavailable =
        collab_call(&tools, "collab_read_feed", json!({ "roomId": "room-1" })).unwrap_err();
    assert_eq!(unavailable.code, error_code::UNAVAILABLE);
}

#[test]
fn collab_argument_validation_and_dispatch() {
    let tools = FlintOrchestrationTools::new(CollabOnlyBackend {
        calls: Mutex::new(Vec::new()),
    });

    // read_feed: required roomId, clamped limit.
    let missing_room = collab_call(&tools, "collab_read_feed", json!({ "threadId": "t" }))
        .unwrap_err();
    assert_eq!(missing_room.code, error_code::INVALID_PARAMS);
    collab_call(
        &tools,
        "collab_read_feed",
        json!({ "roomId": "room-1", "limit": 999, "sinceEventId": "ev-1" }),
    )
    .expect("read_feed dispatches");
    let read_feed = tools.backend().recorded("collab_read_feed").unwrap();
    assert_eq!(read_feed["roomId"], json!("room-1"));
    assert_eq!(read_feed["limit"], json!(500));
    assert_eq!(read_feed["sinceEventId"], json!("ev-1"));

    // post: empty body and blank mention ids are rejected.
    let empty_body =
        collab_call(&tools, "collab_post", json!({ "roomId": "room-1", "body": "" }))
            .unwrap_err();
    assert_eq!(empty_body.code, error_code::INVALID_PARAMS);
    let blank_mention = collab_call(
        &tools,
        "collab_post",
        json!({
            "roomId": "room-1",
            "body": "hi",
            "mentions": [{ "roomAgentId": " " }]
        }),
    )
    .unwrap_err();
    assert_eq!(blank_mention.code, error_code::INVALID_PARAMS);
    collab_call(
        &tools,
        "collab_post",
        json!({
            "roomId": "room-1",
            "body": "hello room",
            "threadId": "thread-1",
            "mentions": [{ "roomAgentId": "dev1:ast", "displayName": "Ast" }],
            "callerRoomAgentId": "dev1:ast"
        }),
    )
    .expect("post dispatches");
    let post = tools.backend().recorded("collab_post").unwrap();
    assert_eq!(post["bodyMarkdown"], json!("hello room"));
    assert_eq!(post["threadId"], json!("thread-1"));
    assert_eq!(post["mentions"][0]["roomAgentId"], json!("dev1:ast"));
    assert_eq!(post["callerRoomAgentId"], json!("dev1:ast"));

    // item_update: action required; add needs title; others need itemId.
    let missing_action = collab_call(
        &tools,
        "collab_item_update",
        json!({ "roomId": "room-1" }),
    )
    .unwrap_err();
    assert_eq!(missing_action.code, error_code::INVALID_PARAMS);
    let add_without_title = collab_call(
        &tools,
        "collab_item_update",
        json!({ "roomId": "room-1", "action": "add" }),
    )
    .unwrap_err();
    assert_eq!(add_without_title.code, error_code::INVALID_PARAMS);
    let status_without_item = collab_call(
        &tools,
        "collab_item_update",
        json!({ "roomId": "room-1", "action": "status", "status": "done" }),
    )
    .unwrap_err();
    assert_eq!(status_without_item.code, error_code::INVALID_PARAMS);
    collab_call(
        &tools,
        "collab_item_update",
        json!({ "roomId": "room-1", "action": "add", "title": "Ship lane 3" }),
    )
    .expect("item add dispatches");
    let item_update = tools.backend().recorded("collab_item_update").unwrap();
    assert_eq!(item_update["action"], json!("add"));
    assert_eq!(item_update["title"], json!("Ship lane 3"));

    // publish: empty summary rejected; defaults autoCommit=true, pushBranch=false.
    let empty_summary = collab_call(
        &tools,
        "collab_publish_artifact",
        json!({ "roomId": "room-1", "summary": "  " }),
    )
    .unwrap_err();
    assert_eq!(empty_summary.code, error_code::INVALID_PARAMS);
    collab_call(
        &tools,
        "collab_publish_artifact",
        json!({ "roomId": "room-1", "summary": "lane 3 tools" }),
    )
    .expect("publish dispatches");
    let publish = tools.backend().recorded("collab_publish_artifact").unwrap();
    assert_eq!(publish["autoCommit"], json!(true));
    assert_eq!(publish["pushBranch"], json!(false));

    // handoff: required fields forwarded.
    collab_call(
        &tools,
        "collab_handoff",
        json!({
            "roomId": "room-1",
            "targetAgentId": "dev2:ast-b",
            "objective": "finish review",
            "doneCriteria": ["tests green"]
        }),
    )
    .expect("handoff dispatches");
    let handoff = tools.backend().recorded("collab_handoff").unwrap();
    assert_eq!(handoff["targetAgentId"], json!("dev2:ast-b"));
    assert_eq!(handoff["objective"], json!("finish review"));
    assert_eq!(handoff["doneCriteria"], json!(["tests green"]));

    // yield_to_human: required reason forwarded.
    collab_call(
        &tools,
        "collab_yield_to_human",
        json!({
            "roomId": "room-1",
            "reason": "ambiguous acceptance",
            "blockingQuestions": ["which branch?"],
            "suggestedOptions": ["main", "lane3"]
        }),
    )
    .expect("yield dispatches");
    let yield_to_human = tools.backend().recorded("collab_yield_to_human").unwrap();
    assert_eq!(yield_to_human["reason"], json!("ambiguous acceptance"));
    assert_eq!(
        yield_to_human["blockingQuestions"],
        json!(["which branch?"])
    );
}

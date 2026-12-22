//! In-process `SubagentExtension` (`AgentSpawn`, `AgentList`, `AgentWait`) backed by child `KernelSession`s.
//!
//! Enforces Flint's subagent model resolution order:
//! 1. Explicit `model_id` parameter on `AgentSpawn`
//! 2. Subagent spec's `preferred_model` (`"primary"`, `"fast"`, or fixed model ID)
//! 3. Inherit parent session's active `KernelConfig` (provider, model, keys, proxy)
//!
//! Concurrency is bounded by a shared `tokio::sync::Semaphore` so fan-out waves never exhaust
//! host resources or provider rate limits.

use std::collections::{HashMap, VecDeque};
use std::future::{pending, Future};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use async_trait::async_trait;
use flint_kernel::{
    EventSinkPort, ExtensionMountCtx, HostPorts, KernelConfig, KernelEvent, KernelExtension,
    KernelSession, KernelTool, KernelTurnOutcome, ModelCatalogPort, NoopCheckpointPort,
    NoopEventSink, PermissionIntent, ScopeId, ToolCtx, ToolError, ToolExposure, ToolOutput,
    ToolRegistry, ToolUpdateSink,
};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, Semaphore};
use tokio::task::JoinHandle;
use tokio::time::{sleep_until, Instant};
use tokio_util::sync::CancellationToken;

use super::research_child::{
    mounted_browser_reader, ResearchChildExtension, ResearchRetrievalTool, DEFAULT_RESEARCH_MAX_TURNS,
};
use crate::preset::HarnessPreset;
use crate::presets::subagents::{load_subagent_catalog, SubagentPreset, SubagentSpec};

const DEFAULT_MAX_CONCURRENT_SUBAGENTS: usize = 4;
const DEFAULT_SUBAGENT_MAX_TURNS: u64 = 24;
const DEFAULT_RESEARCH_TIMEOUT: Duration = Duration::from_secs(180);
const TIMED_OUT: &str = "timed_out";
const BACKGROUND_RESULT_TTL: Duration = Duration::from_secs(30 * 60);
const MAX_BACKGROUND_RESULTS: usize = 64;

/// Metadata emitted when a child subagent `KernelSession` is linked to its parent turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubagentLinkInfo {
    pub parent_session_id: String,
    pub parent_turn_id: String,
    pub parent_tool_call_id: String,
    pub child_session_id: String,
    pub agent_type: String,
    pub model_id: String,
    pub background_task_id: Option<String>,
}

impl SubagentLinkInfo {
    /// Reserve a path-safe namespace independent of custom preset names. Before
    /// this namespace, AgentSpawn used sub_<lowercase preset>_<8 hex digits>.
    pub fn is_kernel_child_id(id: &str) -> bool {
        let hex = |s: &str, len| {
            s.len() == len
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        };
        id.strip_prefix("flint-subagent-")
            .is_some_and(|s| hex(s, 32))
            || id
                .strip_prefix("sub_")
                .and_then(|s| s.rsplit_once('_'))
                .is_some_and(|(preset, suffix)| {
                    !preset.is_empty()
                        && preset == preset.to_lowercase()
                        && !preset.contains(['/', '\\'])
                        && hex(suffix, 8)
                })
    }

    pub fn relationship(&self) -> Value {
        json!({
            "kind": "subagent",
            "parentSessionId": self.parent_session_id,
            "parentDialogTurnId": self.parent_turn_id,
            "parentToolCallId": self.parent_tool_call_id,
            "subagentType": self.agent_type,
        })
    }
}

/// TurnStarted itself carries neither the submitted brief nor the parent's tool/turn IDs.
pub type ChildEventSinkFactory =
    Arc<dyn Fn(&SubagentLinkInfo, &str) -> Arc<dyn EventSinkPort> + Send + Sync>;

/// Callback invoked once a child subagent session is opened and linked to its parent turn,
/// allowing hosts to emit `agentic://subagent-session-linked`.
pub type SubagentLinkCallback = Arc<dyn Fn(SubagentLinkInfo) + Send + Sync>;

/// Optional async resolver returning a user-configured model override for a subagent ID
/// (e.g. `ai.agent_model_selections.subagents.builtin.<id>`). Returning `Some("inherit")`
/// explicitly pins the child to the parent session model, bypassing `spec.preferred_model`.
pub type SubagentModelOverrideResolver =
    Arc<dyn Fn(String) -> Pin<Box<dyn Future<Output = Option<String>> + Send>> + Send + Sync>;

#[derive(Clone)]
struct SubagentRuntimeState {
    parent_tools: Weak<ToolRegistry>,
    research_timeout: Duration,
    catalog: Arc<HashMap<String, SubagentSpec>>,
    model_catalog: Option<Arc<dyn ModelCatalogPort>>,
    model_override_resolver: Option<SubagentModelOverrideResolver>,
    limiter: Arc<Semaphore>,
    background_tasks: Arc<Mutex<BackgroundTasks>>,
    child_event_sink_factory: Option<ChildEventSinkFactory>,
    on_session_linked: Option<SubagentLinkCallback>,
}

struct BackgroundTaskEntry {
    subagent_id: String,
    child_session_id: String,
    waiter: oneshot::Sender<CancellationToken>,
    result: mpsc::Receiver<ChildResult>,
}

// Only unclaimed, completed jobs age out. Never evict a queued/running child
// (or a result already claimed by a waiter) to make space in the result cache.
struct BackgroundTasks {
    running: HashMap<String, BackgroundTaskEntry>,
    finished: VecDeque<(Instant, String, BackgroundTaskEntry)>,
    ttl: Duration,
    capacity: usize,
}

impl BackgroundTasks {
    fn new(ttl: Duration, capacity: usize) -> Self {
        Self {
            running: HashMap::new(),
            finished: VecDeque::new(),
            ttl,
            capacity,
        }
    }

    fn spawn(
        registry: &Arc<Mutex<Self>>,
        id: String,
        subagent_id: String,
        child_session_id: String,
        waiter: oneshot::Sender<CancellationToken>,
        run: impl Future<Output = ChildResult> + Send + 'static,
    ) {
        // Register before the worker can publish its task id via on_session_linked.
        let (tx, result) = mpsc::channel(1);
        registry.lock().unwrap().running.insert(
            id.clone(),
            BackgroundTaskEntry {
                subagent_id,
                child_session_id,
                waiter,
                result,
            },
        );
        let registry = Arc::downgrade(registry);
        let worker = tokio::spawn(run);
        tokio::spawn(async move {
            // Observe JoinError too: a panicking worker must not leave a running entry forever.
            if tx.try_send(join_child(worker).await).is_err() {
                return;
            }
            let expiry = registry
                .upgrade()
                .and_then(|r| r.lock().unwrap().finish(&id));
            if let Some(expiry) = expiry {
                tokio::select! {
                    // Claim, eviction, or extension teardown releases this timer early.
                    _ = tx.closed() => {}
                    _ = sleep_until(expiry) => {
                        if let Some(r) = registry.upgrade() {
                            r.lock().unwrap().expire();
                        }
                    }
                }
            }
        });
    }

    fn finish(&mut self, id: &str) -> Option<Instant> {
        let (id, entry) = self.running.remove_entry(id)?;
        let expiry = Instant::now() + self.ttl;
        self.finished.push_back((expiry, id, entry));
        if self.finished.len() > self.capacity {
            self.finished.pop_front();
        }
        Some(expiry)
    }

    fn expire(&mut self) {
        let now = Instant::now();
        while self
            .finished
            .front()
            .is_some_and(|(expiry, ..)| *expiry <= now)
        {
            self.finished.pop_front();
        }
    }

    fn take(&mut self, id: &str) -> Option<BackgroundTaskEntry> {
        self.expire();
        self.running.remove(id).or_else(|| {
            let pos = self.finished.iter().position(|(_, key, _)| key == id)?;
            self.finished.remove(pos).map(|(_, _, task)| task)
        })
    }

    fn take_running(&mut self, id: &str) -> Option<BackgroundTaskEntry> {
        self.expire();
        self.running.remove(id)
    }

    fn finished_entry_info(&mut self, id: &str) -> Option<(String, String)> {
        self.expire();
        self.finished
            .iter()
            .find(|(_, key, _)| key == id)
            .map(|(_, _, task)| (task.subagent_id.clone(), task.child_session_id.clone()))
    }

    fn list(&mut self) -> Vec<Value> {
        self.expire();
        self.running
            .iter()
            .map(|(id, task)| (id, task, false))
            .chain(self.finished.iter().map(|(_, id, task)| (id, task, true)))
            .map(|(id, task, finished)| {
                json!({
                    "task_id": id,
                    "bg_task_id": id,
                    "subagent": task.subagent_id,
                    "agent_type": task.subagent_id,
                    "child_session_id": task.child_session_id,
                    "session_id": task.child_session_id,
                    "finished": finished,
                })
            })
            .collect()
    }
}

type ChildResult = Result<SubagentRunResult, ToolError>;

async fn join_child(worker: JoinHandle<ChildResult>) -> ChildResult {
    worker
        .await
        .map_err(|err| ToolError::Execution(format!("Subagent panicked or was aborted: {err}")))?
}

async fn wait_for_child(
    parent_cancel: &CancellationToken,
    waiter: oneshot::Sender<CancellationToken>,
    result: impl Future<Output = ChildResult>,
) -> ChildResult {
    // An outer select/abort may drop execute() without ever polling it again.
    // Cancel only this child; its worker stays alive to settle the kernel turn.
    let child_cancel = parent_cancel.child_token();
    let _cancel_on_drop = child_cancel.clone().drop_guard();
    let _ = waiter.send(child_cancel);
    // If the caller is still being polled, do not report cancellation until the child
    // has actually settled. A dropped caller still signals the independent worker via
    // the guard above; it does not abort the worker that drives kernel cleanup.
    let result = result.await;
    if parent_cancel.is_cancelled() {
        Err(ToolError::Cancelled)
    } else {
        result
    }
}

#[derive(Debug, Clone)]
struct SubagentRunResult {
    subagent_id: String,
    child_session_id: String,
    status: String,
    summary: String,
    tool_calls: u64,
    model: String,
}

impl SubagentRunResult {
    fn timed_out(
        spec: &SubagentSpec,
        child_session_id: String,
        model: String,
        tool_calls: u64,
        timeout: Duration,
    ) -> Self {
        Self {
            subagent_id: spec.id.clone(),
            child_session_id,
            status: TIMED_OUT.into(),
            summary: research_timeout_summary(timeout),
            tool_calls,
            model,
        }
    }

    fn is_error(&self) -> bool {
        matches!(self.status.as_str(), "error" | TIMED_OUT)
    }
}

fn research_timeout_summary(timeout: Duration) -> String {
    format!(
        "ResearchSpecialist exceeded its {}s deadline; evidence may be incomplete.",
        timeout.as_secs_f64()
    )
}

// Keep the kernel's ordered settlement (no synthetic duplicate terminal event).
// The daemon uses the translated outcome for its durable history settlement.
struct ResearchChildEvents {
    inner: Arc<dyn EventSinkPort>,
    timed_out: CancellationToken,
    terminal_emitted: std::sync::atomic::AtomicBool,
    timeout: Duration,
}

#[async_trait]
impl EventSinkPort for ResearchChildEvents {
    fn emit(&self, mut event: KernelEvent) {
        if let KernelEvent::TurnCompleted { status, summary, .. } = &mut event {
            if self.terminal_emitted.swap(true, std::sync::atomic::Ordering::AcqRel) {
                return;
            }
            if self.timed_out.is_cancelled() {
                *status = TIMED_OUT.into();
                *summary = research_timeout_summary(self.timeout);
            }
        }
        self.inner.emit(event);
    }

    async fn record_model_usage(&self, receipt: flint_kernel::ports::ModelCallUsage<'_>) {
        tokio::select! {
            biased;
            _ = self.timed_out.cancelled() => {},
            _ = self.inner.record_model_usage(receipt) => {},
        }
    }

    fn stream_draft_rollback(&self) -> Option<&dyn flint_kernel::ports::StreamDraftRollback> {
        self.inner.stream_draft_rollback()
    }
}

async fn resolve_child_config(
    parent_cfg: &KernelConfig,
    spec: &SubagentSpec,
    requested_model: Option<&str>,
    spec_model: Option<&str>,
    model_override_resolver: Option<&SubagentModelOverrideResolver>,
    model_catalog: Option<&Arc<dyn ModelCatalogPort>>,
) -> KernelConfig {
    let mut child = parent_cfg.clone();
    let cap = if spec.is_research_specialist() {
        DEFAULT_RESEARCH_MAX_TURNS
    } else {
        DEFAULT_SUBAGENT_MAX_TURNS
    };
    child.max_turns = Some(parent_cfg.max_turns.unwrap_or(cap).min(cap));
    child.compaction.enabled = false;

    let explicit = requested_model
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("inherit"))
        .map(str::to_owned);

    let user_override = if explicit.is_none() {
        match model_override_resolver {
            Some(resolver) => resolver(spec.id.clone())
                .await
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            None => None,
        }
    } else {
        None
    };

    let selector = if explicit.is_some() {
        explicit
    } else if let Some(ov) = user_override {
        if ov.eq_ignore_ascii_case("inherit") {
            None
        } else {
            Some(ov)
        }
    } else {
        spec_model
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("inherit"))
            .map(str::to_owned)
    };

    if let (Some(sel), Some(cat)) = (selector.as_deref(), model_catalog) {
        if let Some(resolved) = cat.resolve_model(sel).await {
            resolved.apply_to(&mut child);
        }
    }
    child
}

async fn execute_child_subagent(
    spec: SubagentSpec,
    child_id: String,
    prompt: String,
    parent_ctx: ToolCtx,
    requested_model: Option<String>,
    background_task_id: Option<String>,
    browser_reader: Option<Arc<dyn KernelTool>>,
    state: SubagentRuntimeState,
    waiter: oneshot::Receiver<CancellationToken>,
) -> ChildResult {
    // A background spawn has no cancellation owner until AgentWait or AgentInterrupt claims it.
    // Once attached, observe that waiter's token in the worker itself, even
    // while the tool future is not being polled.
    let cancelled = async {
        match waiter.await {
            Ok(cancel) => cancel.cancelled().await,
            Err(_) => pending().await,
        }
    };
    tokio::pin!(cancelled);
    let research = spec.is_research_specialist();
    // Includes time queued behind the limiter or spent resolving the child model.
    let deadline = async {
        if research {
            tokio::time::sleep(state.research_timeout).await;
        } else {
            pending::<()>().await;
        }
    };
    tokio::pin!(deadline);
    let prepare = async {
        let permit = state
            .limiter
            .acquire()
            .await
            .map_err(|err| ToolError::Execution(err.to_string()))?;
        let config = resolve_child_config(
            &parent_ctx.config,
            &spec,
            requested_model.as_deref(),
            spec.preferred_model.as_deref(),
            state.model_override_resolver.as_ref(),
            state.model_catalog.as_ref(),
        )
        .await;
        Ok::<_, ToolError>((permit, config))
    };
    let (_permit, child_cfg) = tokio::select! {
        biased;
        _ = &mut cancelled => return Err(ToolError::Cancelled),
        _ = &mut deadline => return Ok(SubagentRunResult::timed_out(
            &spec, child_id, parent_ctx.config.model.clone(), 0, state.research_timeout,
        )),
        ready = prepare => ready?,
    };
    let model_used = child_cfg.model.clone();

    let link = SubagentLinkInfo {
        parent_session_id: parent_ctx.session_id.clone(),
        parent_turn_id: parent_ctx.turn_id.clone(),
        parent_tool_call_id: parent_ctx.call_id.clone(),
        child_session_id: child_id.clone(),
        agent_type: spec.id.clone(),
        model_id: model_used.clone(),
        background_task_id,
    };
    let child_dir = parent_ctx.session_dir.join("subagents").join(&child_id);
    // Authoritative even if the host has no event consumer (headless/restart).
    flint_kernel::transcript::write_json_atomic(
        &child_dir.join("metadata.json"),
        &json!({ "sessionId": child_id, "sessionKind": "subagent", "relationship": link.relationship() }),
    ).map_err(|e| ToolError::Execution(format!("Failed to record subagent identity: {e}")))?;
    let child_events: Arc<dyn EventSinkPort> = match &state.child_event_sink_factory {
        Some(factory) => factory(&link, &prompt),
        None => Arc::new(NoopEventSink),
    };
    let research_events = research.then(|| Arc::new(ResearchChildEvents {
        inner: Arc::clone(&child_events),
        timed_out: CancellationToken::new(),
        terminal_emitted: Default::default(),
        timeout: state.research_timeout,
    }));
    let child_ports = HostPorts {
        workspace: Arc::clone(&parent_ctx.ports.workspace),
        permissions: Arc::clone(&parent_ctx.ports.permissions),
        user_input: None,
        checkpoints: Arc::new(NoopCheckpointPort),
        events: match &research_events {
            Some(events) => {
                let sink: Arc<dyn EventSinkPort> = events.clone();
                sink
            },
            None => child_events,
        },
    };

    let preset = SubagentPreset::new(spec.clone());
    let mut session = match KernelSession::open_with_session_id(
        child_dir.clone(),
        Some(&child_id),
        &spec.id,
        &spec.system_prompt,
        child_cfg,
        child_ports,
    ) {
        Ok(s) => s,
        Err(err) => {
            return Ok(SubagentRunResult {
                subagent_id: spec.id,
                child_session_id: child_id,
                status: "error".into(),
                summary: format!("failed to create subagent session: {err}"),
                tool_calls: 0,
                model: model_used,
            });
        }
    };

    let linked_child_session_id = session.session_id().to_string();
    if let Some(on_linked) = &state.on_session_linked {
        on_linked(link);
    }

    let scope = ScopeId::new();
    for tool in preset.build_tools(&session).into_iter().chain(browser_reader) {
        if research {
            session.tools().register(scope, Arc::new(ResearchRetrievalTool(tool)));
        } else {
            session.tools().register(scope, tool);
        }
    }
    if research {
        session.extensions().mount(
            scope,
            Arc::new(ResearchChildExtension::default()),
            session.tools(),
            session.session_id(),
            &child_dir,
            session.config(),
            session.ports(),
        ).await.map_err(ToolError::Execution)?;
    }

    let queue = session.queue();
    let epoch = queue.cancel_epoch();
    let child_turn_id = format!("turn_{}", uuid::Uuid::new_v4().simple());
    let outcome = {
        // The kernel replaces its token at turn start. Cancel the queue, not a
        // snapshot token; use the pre-bridge epoch even if cancellation wins
        // before submit is first polled. Always drive the turn to settlement.
        let turn = session.submit_turn_with_id_and_cancel_epoch(Some(child_turn_id.clone()), prompt, vec![], epoch);
        tokio::pin!(turn);
        tokio::select! {
            biased;
            _ = &mut cancelled => {
                queue.cancel();
                Some(turn.await)
            }
            _ = &mut deadline => {
                if let Some(events) = &research_events {
                    events.timed_out.cancel();
                }
                queue.cancel();
                // Prefer normal kernel settlement, but a stuck tool or extension
                // cannot hold AgentWait beyond the deadline plus bounded cleanup.
                tokio::time::timeout(Duration::from_secs(2), &mut turn).await.ok()
            }
            outcome = &mut turn => Some(outcome),
        }
    };
    if let Some(events) = research_events.as_ref().filter(|e| e.timed_out.is_cancelled()) {
        if !events.terminal_emitted.load(std::sync::atomic::Ordering::Acquire) {
            events.emit(KernelEvent::TurnCompleted {
                session_id: linked_child_session_id.clone(), turn_id: child_turn_id,
                status: TIMED_OUT.into(), summary: research_timeout_summary(state.research_timeout),
            });
        }
        return Ok(SubagentRunResult::timed_out(
            &spec, linked_child_session_id, model_used, session.meta().tool_calls, state.research_timeout,
        ));
    }
    let outcome = outcome.expect("only a research timeout can omit a kernel outcome");
    let status = outcome.status_str().to_string();
    let summary = match outcome {
        KernelTurnOutcome::Completed(s) => s,
        other => other.summary_text().to_string(),
    };

    Ok(SubagentRunResult {
        subagent_id: spec.id,
        child_session_id: linked_child_session_id,
        status,
        summary,
        tool_calls: session.meta().tool_calls,
        model: model_used,
    })
}

// ---------------------------------------------------------------------------------------------
// AgentList / AgentSpawn / AgentWait tools (all Deferred)
// ---------------------------------------------------------------------------------------------

struct AgentListTool {
    state: SubagentRuntimeState,
}

#[async_trait]
impl KernelTool for AgentListTool {
    fn name(&self) -> &str {
        "AgentList"
    }

    fn description(&self) -> String {
        "List available built-in and custom subagents (IDs, read-only status, descriptions) and any active background tasks.".into()
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    async fn execute(
        &self,
        _input: Value,
        _ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let mut agents: Vec<Value> = self
            .state
            .catalog
            .values()
            .map(|s| {
                json!({
                    "id": s.id,
                    "name": s.name,
                    "readonly": s.readonly,
                    "description": s.description,
                    "preferred_model": s.preferred_model,
                    "source": s.source,
                })
            })
            .collect();
        agents.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));

        let active_bg = self.state.background_tasks.lock().unwrap().list();

        let payload = json!({ "agents": agents, "background_tasks": active_bg });
        Ok(ToolOutput {
            content_for_llm: serde_json::to_string_pretty(&payload).unwrap_or_default(),
            structured_result: Some(payload),
            ..Default::default()
        })
    }
}

struct AgentSpawnTool {
    state: SubagentRuntimeState,
}

#[async_trait]
impl KernelTool for AgentSpawnTool {
    fn name(&self) -> &str {
        "AgentSpawn"
    }

    fn description(&self) -> String {
        "Spawn an isolated in-process subagent (e.g. `Explore`, `GeneralPurpose`, `ResearchSpecialist`, `ReviewWorker`, `Verifier`) for a focused subtask. Set `background: true` to run asynchronously and collect later with `AgentWait`.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "agent": { "type": "string", "description": "Subagent ID (e.g. `Explore`, `GeneralPurpose`, `Verifier`)." },
                "prompt": { "type": "string", "description": "Clear, self-contained task brief for the subagent." },
                "model_id": { "type": "string", "description": "Optional model override (`primary`, `fast`, or model ID)." },
                "background": { "type": "boolean", "description": "If true, return a `task_id` immediately for later `AgentWait`." }
            },
            "required": ["agent", "prompt"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }

    fn concurrency_safe(&self, input: &Value) -> bool {
        input
            .get("agent")
            .or_else(|| input.get("agent_type"))
            .and_then(Value::as_str)
            .and_then(|id| self.state.catalog.get(id))
            .is_some_and(|s| s.readonly)
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let preset_id = input
            .get("agent")
            .or_else(|| input.get("agent_type"))
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        if self
            .state
            .catalog
            .get(&preset_id)
            .is_some_and(|s| s.readonly)
        {
            return Vec::new();
        }
        vec![PermissionIntent::Subagent { preset_id }]
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let agent_id = input
            .get("agent")
            .or_else(|| input.get("agent_type"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ToolError::InvalidInput("AgentSpawn requires `agent`".into()))?;
        let prompt = input
            .get("prompt")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                ToolError::InvalidInput("AgentSpawn requires non-empty `prompt`".into())
            })?
            .to_string();
        let model_id = input
            .get("model_id")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let background = input
            .get("background")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let Some(spec) = self.state.catalog.get(agent_id).cloned() else {
            let mut ids: Vec<&str> = self.state.catalog.keys().map(String::as_str).collect();
            ids.sort();
            return Ok(ToolOutput::error(format!(
                "Unknown subagent `{agent_id}`. Available: {}",
                ids.join(", ")
            )));
        };

        let child_id = format!("flint-subagent-{}", uuid::Uuid::new_v4().simple());
        let task_id = background.then(|| format!("bg_{}", uuid::Uuid::new_v4().simple()));
        let (waiter, owner) = oneshot::channel();
        let browser_reader = if spec.is_research_specialist() {
            self.state.parent_tools.upgrade().and_then(|tools| mounted_browser_reader(&tools))
        } else {
            None
        };
        let run = execute_child_subagent(
            spec,
            child_id.clone(),
            prompt,
            ctx.clone(),
            model_id,
            task_id.clone(),
            browser_reader,
            self.state.clone(),
            owner,
        );
        if let Some(task_id) = task_id {
            BackgroundTasks::spawn(
                &self.state.background_tasks,
                task_id.clone(),
                agent_id.to_string(),
                child_id.clone(),
                waiter,
                run,
            );
            return Ok(ToolOutput {
                content_for_llm: format!(
                    "Started background subagent `{}` with task_id `{task_id}` (session `{child_id}`). Call `AgentWait` to collect its result or `AgentInterrupt` to cancel it.",
                    agent_id
                ),
                structured_result: Some(json!({
                    "task_id": task_id,
                    "bg_task_id": task_id,
                    "subagent": agent_id,
                    "agent_type": agent_id,
                    "child_session_id": child_id,
                    "session_id": child_id,
                    "status": "started",
                })),
                ..Default::default()
            });
        }

        let res = wait_for_child(&ctx.cancel, waiter, async {
            join_child(tokio::spawn(run)).await
        })
        .await?;
        Ok(ToolOutput {
            content_for_llm: format!(
                "[Subagent {} | status={} | model={} | tool_calls={}]\n{}",
                res.subagent_id, res.status, res.model, res.tool_calls, res.summary
            ),
            structured_result: Some(json!({
                "subagent": res.subagent_id,
                "agent_type": res.subagent_id,
                "child_session_id": res.child_session_id,
                "session_id": res.child_session_id,
                "status": res.status,
                "outcome": res.status,
                "model": res.model,
                "tool_calls": res.tool_calls,
                "summary": res.summary,
            })),
            is_error: res.is_error(),
            ..Default::default()
        })
    }
}

fn extract_requested_task_ids(input: &Value) -> Vec<String> {
    let mut ids = Vec::new();
    let mut push_unique = |raw: &str| {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && !ids.iter().any(|existing| existing == trimmed) {
            ids.push(trimmed.to_string());
        }
    };
    for key in ["task_id", "bg_task_id"] {
        if let Some(s) = input.get(key).and_then(Value::as_str) {
            push_unique(s);
        }
    }
    for key in ["task_ids", "bg_task_ids"] {
        if let Some(arr) = input.get(key).and_then(Value::as_array) {
            for item in arr {
                if let Some(s) = item.as_str() {
                    push_unique(s);
                }
            }
        }
    }
    ids
}

struct AgentWaitTool {
    state: SubagentRuntimeState,
}

#[async_trait]
impl KernelTool for AgentWaitTool {
    fn name(&self) -> &str {
        "AgentWait"
    }

    fn description(&self) -> String {
        format!(
            "Claim one or more background AgentSpawn results concurrently (`task_id` or `task_ids`). Unclaimed results expire after {} minutes; only the latest {} are retained.",
            BACKGROUND_RESULT_TTL.as_secs() / 60,
            MAX_BACKGROUND_RESULTS
        )
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "task_id": { "type": "string", "description": "Single task ID returned by `AgentSpawn`." },
                "task_ids": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Batch of task IDs returned by `AgentSpawn` to await concurrently."
                },
                "bg_task_ids": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Alias for `task_ids`."
                }
            },
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let requested_ids = extract_requested_task_ids(&input);
        if requested_ids.is_empty() {
            return Err(ToolError::InvalidInput(
                "AgentWait requires `task_id` or non-empty `task_ids`".into(),
            ));
        }

        let claimed: Vec<(String, Option<BackgroundTaskEntry>)> = {
            let mut guard = self.state.background_tasks.lock().unwrap();
            requested_ids
                .iter()
                .map(|id| (id.clone(), guard.take(id)))
                .collect()
        };

        if claimed.len() == 1 && claimed[0].1.is_none() {
            return Ok(ToolOutput::error(format!(
                "No background subagent task found for task_id `{}`.",
                claimed[0].0
            )));
        }

        let futures = claimed.into_iter().map(|(task_id, entry)| {
            let cancel = ctx.cancel.clone();
            async move {
                let Some(mut entry) = entry else {
                    return Ok::<(String, Result<SubagentRunResult, String>), ToolError>((
                        task_id.clone(),
                        Err(format!("No background subagent task found for task_id `{task_id}`.")),
                    ));
                };
                match wait_for_child(&cancel, entry.waiter, async {
                    entry.result.recv().await.ok_or_else(|| {
                        ToolError::Execution(format!(
                            "Background subagent `{}` lost its result",
                            entry.subagent_id
                        ))
                    })?
                })
                .await
                {
                    Ok(res) => Ok((task_id, Ok(res))),
                    Err(ToolError::Cancelled) => Err(ToolError::Cancelled),
                    Err(err) => Ok((task_id, Err(err.to_string()))),
                }
            }
        });

        let outcomes = futures_util::future::join_all(futures).await;
        let mut results_json = Vec::with_capacity(outcomes.len());
        let mut llm_sections = Vec::with_capacity(outcomes.len());
        let mut any_error = false;
        let mut single_ok: Option<(String, SubagentRunResult)> = None;

        for outcome in outcomes {
            let (task_id, result) = outcome?;
            match result {
                Ok(res) => {
                    if res.is_error() {
                        any_error = true;
                    }
                    llm_sections.push(format!(
                        "[Subagent {} | task_id={} | status={} | tool_calls={}]\n{}",
                        res.subagent_id, task_id, res.status, res.tool_calls, res.summary
                    ));
                    results_json.push(json!({
                        "task_id": task_id,
                        "bg_task_id": task_id,
                        "subagent": res.subagent_id,
                        "agent_type": res.subagent_id,
                        "child_session_id": res.child_session_id,
                        "session_id": res.child_session_id,
                        "status": res.status,
                        "outcome": res.status,
                        "model": res.model,
                        "tool_calls": res.tool_calls,
                        "summary": res.summary,
                    }));
                    if requested_ids.len() == 1 {
                        single_ok = Some((task_id, res));
                    }
                }
                Err(err_msg) => {
                    any_error = true;
                    llm_sections.push(format!("[task_id={task_id} | status=error]\n{err_msg}"));
                    results_json.push(json!({
                        "task_id": task_id,
                        "bg_task_id": task_id,
                        "status": "error",
                        "outcome": "error",
                        "error": err_msg,
                    }));
                }
            }
        }

        let structured = if let Some((task_id, res)) = single_ok {
            json!({
                "task_id": task_id,
                "bg_task_id": task_id,
                "subagent": res.subagent_id,
                "agent_type": res.subagent_id,
                "child_session_id": res.child_session_id,
                "session_id": res.child_session_id,
                "status": res.status,
                "outcome": res.status,
                "model": res.model,
                "tool_calls": res.tool_calls,
                "summary": res.summary,
                "results": results_json,
            })
        } else {
            json!({
                "status": if any_error { "partial_error" } else { "completed" },
                "results": results_json,
            })
        };

        Ok(ToolOutput {
            content_for_llm: llm_sections.join("\n\n"),
            structured_result: Some(structured),
            is_error: any_error,
            ..Default::default()
        })
    }
}

struct AgentInterruptTool {
    state: SubagentRuntimeState,
}

#[async_trait]
impl KernelTool for AgentInterruptTool {
    fn name(&self) -> &str {
        "AgentInterrupt"
    }

    fn description(&self) -> String {
        "Cancel one or more running background subagents (`task_id` or `task_ids`) cleanly without interrupting the parent turn.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "task_id": { "type": "string", "description": "Running background task ID to cancel." },
                "task_ids": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Batch of running background task IDs to cancel."
                },
                "bg_task_ids": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Alias for `task_ids`."
                }
            },
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        false
    }

    async fn execute(
        &self,
        input: Value,
        _ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let requested_ids = extract_requested_task_ids(&input);
        if requested_ids.is_empty() {
            return Err(ToolError::InvalidInput(
                "AgentInterrupt requires `task_id` or non-empty `task_ids`".into(),
            ));
        }

        let mut interrupted = 0usize;
        let mut results = Vec::with_capacity(requested_ids.len());
        let mut single_session_id: Option<String> = None;

        for task_id in &requested_ids {
            let entry = {
                let mut guard = self.state.background_tasks.lock().unwrap();
                guard.take_running(task_id)
            };
            if let Some(entry) = entry {
                let cancel = CancellationToken::new();
                cancel.cancel();
                let _ = entry.waiter.send(cancel);
                interrupted += 1;
                if requested_ids.len() == 1 {
                    single_session_id = Some(entry.child_session_id.clone());
                }
                results.push(json!({
                    "task_id": task_id,
                    "bg_task_id": task_id,
                    "subagent": entry.subagent_id,
                    "agent_type": entry.subagent_id,
                    "child_session_id": entry.child_session_id,
                    "session_id": entry.child_session_id,
                    "status": "interrupted",
                }));
            } else {
                let finished_info = self
                    .state
                    .background_tasks
                    .lock()
                    .unwrap()
                    .finished_entry_info(task_id);
                if let Some((subagent_id, child_session_id)) = finished_info {
                    if requested_ids.len() == 1 {
                        single_session_id = Some(child_session_id.clone());
                    }
                    results.push(json!({
                        "task_id": task_id,
                        "bg_task_id": task_id,
                        "subagent": subagent_id,
                        "agent_type": subagent_id,
                        "child_session_id": child_session_id,
                        "session_id": child_session_id,
                        "status": "already_finished",
                    }));
                } else {
                    results.push(json!({
                        "task_id": task_id,
                        "bg_task_id": task_id,
                        "status": "not_found",
                    }));
                }
            }
        }

        let mut payload = json!({
            "action": "interrupt",
            "interrupted_background_tasks": interrupted,
            "results": results,
        });
        if let (Some(sid), Some(obj)) = (single_session_id, payload.as_object_mut()) {
            obj.insert("child_session_id".into(), Value::String(sid.clone()));
            obj.insert("session_id".into(), Value::String(sid));
        }

        Ok(ToolOutput {
            content_for_llm: format!(
                "Interrupted {interrupted}/{} background subagent task(s).",
                requested_ids.len()
            ),
            structured_result: Some(payload),
            ..Default::default()
        })
    }
}

pub struct SubagentExtension {
    // Own the parent registry handle here; a tool inside it owning the handle
    // would create a strong reference cycle.
    parent_tools: Mutex<Option<Arc<ToolRegistry>>>,
    workspace_root: PathBuf,
    model_catalog: Option<Arc<dyn ModelCatalogPort>>,
    model_override_resolver: Option<SubagentModelOverrideResolver>,
    max_concurrency: usize,
    readonly_only: bool,
    allowed_agents: Option<Vec<String>>,
    child_event_sink_factory: Option<ChildEventSinkFactory>,
    on_session_linked: Option<SubagentLinkCallback>,
}

impl SubagentExtension {
    pub fn new(
        workspace_root: PathBuf,
        model_catalog: Option<Arc<dyn ModelCatalogPort>>,
        max_concurrency: usize,
    ) -> Self {
        Self {
            parent_tools: Mutex::new(None),
            workspace_root,
            model_catalog,
            model_override_resolver: None,
            max_concurrency: max_concurrency.max(1),
            readonly_only: false,
            allowed_agents: None,
            child_event_sink_factory: None,
            on_session_linked: None,
        }
    }

    pub fn for_workspace(workspace_root: PathBuf) -> Self {
        Self::new(workspace_root, None, DEFAULT_MAX_CONCURRENT_SUBAGENTS)
    }

    /// Restricts mounted subagent catalog to read-only subagent specs only.
    pub fn with_readonly_only(mut self, readonly_only: bool) -> Self {
        self.readonly_only = readonly_only;
        self
    }

    /// Restricts mounted subagent catalog to an explicit allowlist of subagent IDs (case-insensitive).
    pub fn with_allowed_agents<I, S>(mut self, agent_ids: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.allowed_agents = Some(agent_ids.into_iter().map(Into::into).collect());
        self
    }

    /// Configures a factory creating a live `EventSinkPort` for each spawned child session,
    /// invoked with its durable link and actual first-turn prompt.
    pub fn with_child_event_sink_factory(mut self, factory: ChildEventSinkFactory) -> Self {
        self.child_event_sink_factory = Some(factory);
        self
    }

    /// Configures an optional async resolver for user-configured subagent model overrides.
    pub fn with_model_override_resolver(mut self, resolver: SubagentModelOverrideResolver) -> Self {
        self.model_override_resolver = Some(resolver);
        self
    }

    /// Configures a callback notified whenever a child subagent session is opened and linked
    /// to its parent turn (e.g. to emit `agentic://subagent-session-linked`).
    pub fn with_on_session_linked(mut self, callback: SubagentLinkCallback) -> Self {
        self.on_session_linked = Some(callback);
        self
    }
}

#[async_trait]
impl KernelExtension for SubagentExtension {
    fn id(&self) -> &str {
        "flint-subagents"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        let mut loaded = load_subagent_catalog(&self.workspace_root);
        if self.readonly_only {
            loaded.retain(|_, spec| spec.readonly);
        }
        if let Some(allowed) = &self.allowed_agents {
            loaded.retain(|id, _| allowed.iter().any(|a| a.eq_ignore_ascii_case(id)));
        }
        let catalog = Arc::new(loaded);
        let parent_tools = Arc::new(ctx.tools.clone());
        let state = SubagentRuntimeState {
            parent_tools: Arc::downgrade(&parent_tools),
            research_timeout: DEFAULT_RESEARCH_TIMEOUT,
            catalog,
            model_catalog: self.model_catalog.clone(),
            model_override_resolver: self.model_override_resolver.clone(),
            limiter: Arc::new(Semaphore::new(self.max_concurrency)),
            background_tasks: Arc::new(Mutex::new(BackgroundTasks::new(
                BACKGROUND_RESULT_TTL,
                MAX_BACKGROUND_RESULTS,
            ))),
            child_event_sink_factory: self.child_event_sink_factory.clone(),
            on_session_linked: self.on_session_linked.clone(),
        };
        *self.parent_tools.lock().unwrap() = Some(parent_tools);
        ctx.register_tool(Arc::new(AgentListTool {
            state: state.clone(),
        }));
        ctx.register_tool(Arc::new(AgentSpawnTool {
            state: state.clone(),
        }));
        ctx.register_tool(Arc::new(AgentWaitTool {
            state: state.clone(),
        }));
        ctx.register_tool(Arc::new(AgentInterruptTool { state }));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::post;
    use axum::{Json, Router};
    use flint_kernel::{noop_update_sink, ProviderKind};
    use tokio::net::TcpListener;
    use tokio_util::sync::CancellationToken;

    // The mock provider holds each HTTP request until released. A cancelled
    // TurnCompleted while held comes from the real kernel, not the tool future.
    struct GatedChildren {
        _dir: tempfile::TempDir,
        state: SubagentRuntimeState,
        ctx: ToolCtx,
        requests: mpsc::UnboundedReceiver<oneshot::Sender<()>>,
        completed: mpsc::UnboundedReceiver<(String, String)>,
    }

    impl GatedChildren {
        async fn new() -> Self {
            struct Sink(mpsc::UnboundedSender<(String, String)>);
            impl EventSinkPort for Sink {
                fn emit(&self, event: flint_kernel::KernelEvent) {
                    if let flint_kernel::KernelEvent::TurnCompleted {
                        session_id, status, ..
                    } = event
                    {
                        let _ = self.0.send((session_id, status));
                    }
                }
            }

            let (request_tx, requests) = mpsc::unbounded_channel();
            let app = Router::new().route(
                "/v1/chat/completions",
                post(move || {
                    let tx = request_tx.clone();
                    async move {
                        let (reply, held) = oneshot::channel::<()>();
                        tx.send(reply).unwrap();
                        let _ = held.await;
                        Json(json!({
                            "id": "child", "model": "mock-fast",
                            "choices": [{ "index": 0, "finish_reason": "stop",
                                "message": { "role": "assistant", "content": "done" } }],
                            "usage": { "prompt_tokens": 10, "completion_tokens": 1 }
                        }))
                    }
                }),
            );
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

            let dir = tempfile::tempdir().unwrap();
            let (events, completed) = mpsc::unbounded_channel();
            let state = SubagentRuntimeState {
                parent_tools: Weak::new(),
                research_timeout: DEFAULT_RESEARCH_TIMEOUT,
                catalog: Arc::new(
                    crate::presets::subagents::builtin_subagent_specs()
                        .into_iter()
                        .map(|s| (s.id.clone(), s))
                        .collect(),
                ),
                model_catalog: None,
                model_override_resolver: None,
                limiter: Arc::new(Semaphore::new(4)),
                background_tasks: Arc::new(Mutex::new(BackgroundTasks::new(
                    BACKGROUND_RESULT_TTL,
                    MAX_BACKGROUND_RESULTS,
                ))),
                child_event_sink_factory: Some(Arc::new(move |_, _| {
                    Arc::new(Sink(events.clone()))
                })),
                on_session_linked: None,
            };
            let ctx = ToolCtx {
                session_id: "parent".into(),
                session_dir: dir.path().join("parent"),
                turn_id: "turn".into(),
                call_id: "spawn".into(),
                config: Arc::new(KernelConfig {
                    provider: ProviderKind::OpenAiChat,
                    model: "mock-fast".into(),
                    api_base: format!("http://{addr}/v1"),
                    stream: false,
                    workdir: dir.path().to_owned(),
                    ..KernelConfig::default()
                }),
                ports: HostPorts::local_default(dir.path()),
                cancel: CancellationToken::new(),
            };
            Self {
                _dir: dir,
                state,
                ctx,
                requests,
                completed,
            }
        }
    }

    async fn next<T>(rx: &mut mpsc::UnboundedReceiver<T>) -> T {
        tokio::time::timeout(Duration::from_secs(10), rx.recv())
            .await
            .expect("timed out waiting for child kernel")
            .expect("sender closed")
    }

    async fn start_background(tool: &AgentSpawnTool, ctx: &ToolCtx) -> String {
        let out = tool
            .execute(
                json!({"agent":"Explore", "prompt":"test", "background":true}),
                ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        out.structured_result.unwrap()["task_id"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    #[tokio::test]
    async fn research_deadline_settles_a_held_model_call_once() {
        let mut h = GatedChildren::new().await;
        h.state.research_timeout = Duration::from_secs(60);
        let tool = AgentSpawnTool { state: h.state.clone() };
        let mut call = tool.execute(
            json!({"agent":"ResearchSpecialist", "prompt":"test"}),
            &h.ctx,
            noop_update_sink(),
        );
        assert!(futures_util::poll!(&mut call).is_pending());
        let _held = next(&mut h.requests).await;
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(61)).await;
        let result = call.await.unwrap();
        assert!(result.is_error);
        let result = result.structured_result.unwrap();
        assert_eq!(result["status"], TIMED_OUT);
        assert_eq!(result["outcome"], TIMED_OUT);
        let (session_id, status) = next(&mut h.completed).await;
        assert_eq!(result["child_session_id"].as_str(), Some(session_id.as_str()));
        assert_eq!(status, TIMED_OUT);
        assert!(h.completed.try_recv().is_err());
        assert_eq!(h.state.limiter.available_permits(), 4);
        assert!(!h.ctx.cancel.is_cancelled());
    }

    #[tokio::test]
    async fn research_deadline_includes_waiting_for_capacity_in_background() {
        let mut h = GatedChildren::new().await;
        h.state.research_timeout = Duration::from_secs(2);
        let _permits = h.state.limiter.clone().acquire_many_owned(4).await.unwrap();
        tokio::time::pause();
        let spawn = AgentSpawnTool { state: h.state.clone() };
        let call = spawn.execute(
            json!({"agent":"ResearchSpecialist", "prompt":"test", "background":true}),
            &h.ctx,
            noop_update_sink(),
        ).await.unwrap().structured_result.unwrap();
        let wait = AgentWaitTool { state: h.state.clone() };
        let result = wait.execute(
            json!({"task_ids": [call["task_id"]]}),
            &h.ctx,
            noop_update_sink(),
        ).await.unwrap();
        assert!(result.is_error);
        let result = result.structured_result.unwrap();
        assert_eq!(result["status"], TIMED_OUT);
        assert_eq!(result["child_session_id"], call["child_session_id"]);
        assert!(h.requests.try_recv().is_err());
        assert!(h.completed.try_recv().is_err());
    }

    #[tokio::test]
    async fn concurrent_foreground_drop_and_cancel_settle_the_correct_child_turns() {
        let mut h = GatedChildren::new().await;
        let tool = AgentSpawnTool {
            state: h.state.clone(),
        };
        let spawn = || {
            tool.execute(
                json!({"agent":"Explore", "prompt":"test"}),
                &h.ctx,
                noop_update_sink(),
            )
        };

        let mut dropped = spawn();
        assert!(futures_util::poll!(&mut dropped).is_pending());
        let _held_first = next(&mut h.requests).await;
        let mut sibling = spawn();
        assert!(futures_util::poll!(&mut sibling).is_pending());
        let release_sibling = next(&mut h.requests).await;
        let mut cancelled = spawn();
        assert!(futures_util::poll!(&mut cancelled).is_pending());
        let _held_last = next(&mut h.requests).await;

        drop(dropped);
        let (first_id, status) = next(&mut h.completed).await;
        assert_eq!(status, "cancelled");
        assert!(!h.ctx.cancel.is_cancelled());
        release_sibling.send(()).unwrap();
        assert_eq!(
            sibling.await.unwrap().structured_result.unwrap()["status"],
            "completed"
        );
        assert_eq!(next(&mut h.completed).await.1, "completed");

        // No further polling of the caller is needed to reach the child.
        h.ctx.cancel.cancel();
        let (last_id, status) = next(&mut h.completed).await;
        assert_eq!(status, "cancelled");
        assert_ne!(first_id, last_id);
        assert!(matches!(cancelled.await, Err(ToolError::Cancelled)));
    }

    #[tokio::test]
    async fn background_ignores_its_spawner_but_cancel_or_drop_of_its_waiter_stops_the_turn() {
        let mut h = GatedChildren::new().await;
        let spawn = AgentSpawnTool {
            state: h.state.clone(),
        };
        let wait = AgentWaitTool {
            state: h.state.clone(),
        };
        let permit = h.state.limiter.clone().acquire_many_owned(4).await.unwrap();
        let id = start_background(&spawn, &h.ctx).await;
        h.ctx.cancel.cancel();
        drop(permit);
        let reply = next(&mut h.requests).await;
        let owner = ToolCtx {
            cancel: CancellationToken::new(),
            ..h.ctx.clone()
        };
        reply.send(()).unwrap();
        let result = wait
            .execute(json!({"task_id":id}), &owner, noop_update_sink())
            .await
            .unwrap();
        assert_eq!(result.structured_result.unwrap()["status"], "completed");
        assert_eq!(next(&mut h.completed).await.1, "completed");

        for drop_waiter in [false, true] {
            let id = start_background(&spawn, &owner).await;
            let _held = next(&mut h.requests).await;
            let ctx = ToolCtx {
                cancel: CancellationToken::new(),
                ..owner.clone()
            };
            let mut claim = wait.execute(json!({"task_id":id}), &ctx, noop_update_sink());
            assert!(futures_util::poll!(&mut claim).is_pending());
            assert!(
                wait.execute(json!({"task_id":id}), &owner, noop_update_sink())
                    .await
                    .unwrap()
                    .is_error
            );
            if drop_waiter {
                drop(claim);
            } else {
                ctx.cancel.cancel(); // Keep the wait future alive but unpolled.
            }
            assert_eq!(next(&mut h.completed).await.1, "cancelled");
            assert_eq!(ctx.cancel.is_cancelled(), !drop_waiter);
        }
    }

    #[tokio::test]
    async fn cancellation_between_child_link_and_turn_start_is_not_reset() {
        let mut h = GatedChildren::new().await;
        let cancel = h.ctx.cancel.clone();
        h.state.on_session_linked = Some(Arc::new(move |_| cancel.cancel()));
        let tool = AgentSpawnTool { state: h.state };
        let mut call = tool.execute(
            json!({"agent":"Explore", "prompt":"test"}),
            &h.ctx,
            noop_update_sink(),
        );
        assert!(futures_util::poll!(&mut call).is_pending());
        assert_eq!(next(&mut h.completed).await.1, "cancelled");
        assert!(h.requests.try_recv().is_err());
        assert!(matches!(call.await, Err(ToolError::Cancelled)));
    }

    #[tokio::test(start_paused = true)]
    async fn unclaimed_results_evict_oldest_and_expire_without_another_tool_call() {
        let ttl = Duration::from_secs(30);
        let tasks = Arc::new(Mutex::new(BackgroundTasks::new(ttl, 2)));
        let launch = |id: &str| {
            let (release, gate) = oneshot::channel();
            let (waiter, _owner) = oneshot::channel();
            let id = id.to_owned();
            BackgroundTasks::spawn(
                &tasks,
                id.clone(),
                "Explore".into(),
                format!("flint-subagent-{id}"),
                waiter,
                async move {
                gate.await.unwrap();
                Ok(SubagentRunResult {
                    subagent_id: "Explore".into(),
                    child_session_id: id.clone(),
                    status: "completed".into(),
                    summary: id,
                    tool_calls: 0,
                    model: "mock".into(),
                })
            });
            release
        };

        let long_running = launch("running");
        for id in ["first", "second", "third"] {
            launch(id).send(()).unwrap();
            // Paused time advances only once the runnable jobs have drained.
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        let mut claimed = {
            let mut registry = tasks.lock().unwrap();
            assert!(registry.take("first").is_none());
            assert_eq!(registry.finished.len(), 2);
            registry.take("second").unwrap()
        };
        tokio::time::sleep(ttl + Duration::from_secs(1)).await;
        // Inspect the backing cache before any list/take could prune it.
        assert!(tasks.lock().unwrap().finished.is_empty());
        assert_eq!(
            claimed.result.recv().await.unwrap().unwrap().summary,
            "second"
        );
        long_running.send(()).unwrap();
        tokio::time::sleep(Duration::from_secs(1)).await;
        let mut late = tasks.lock().unwrap().take("running").unwrap();
        assert_eq!(
            late.result.recv().await.unwrap().unwrap().summary,
            "running"
        );
    }

    #[tokio::test]
    async fn subagent_spawn_runs_in_process_child_kernel_session() {
        let app = Router::new().route(
            "/v1/chat/completions",
            post(|| async {
                Json(json!({
                    "id": "sub_1",
                    "model": "mock-fast",
                    "choices": [{
                        "index": 0,
                        "message": { "role": "assistant", "content": "Found 3 matching files." },
                        "finish_reason": "stop"
                    }],
                    "usage": { "prompt_tokens": 50, "completion_tokens": 8 }
                }))
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = tempfile::tempdir().unwrap();
        let mut cfg = KernelConfig::default();
        cfg.provider = ProviderKind::OpenAiChat;
        cfg.model = "mock-fast".into();
        cfg.api_base = format!("http://{addr}/v1");
        cfg.stream = false;
        cfg.workdir = dir.path().to_path_buf();

        let ports = HostPorts::local_default(dir.path());
        let session = KernelSession::open(
            dir.path().join("parent"),
            "standard",
            "",
            cfg.clone(),
            ports.clone(),
        )
        .unwrap();

        let scope = ScopeId::new();
        let ext = Arc::new(SubagentExtension::for_workspace(dir.path().to_path_buf()));
        session
            .extensions()
            .mount(
                scope,
                ext,
                session.tools(),
                session.session_id(),
                &session.session_dir().to_path_buf(),
                &cfg,
                &ports,
            )
            .await
            .unwrap();

        let ctx = ToolCtx {
            session_id: session.session_id().to_string(),
            session_dir: session.session_dir().to_path_buf(),
            turn_id: "t1".into(),
            call_id: "c1".into(),
            config: Arc::new(cfg),
            ports,
            cancel: CancellationToken::new(),
        };

        let spawn = session.tools().get("AgentSpawn").unwrap();
        let out = spawn
            .execute(
                json!({ "agent": "Explore", "prompt": "Find Cargo.toml files" }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(!out.is_error);
        assert!(out.content_for_llm.contains("Found 3 matching files."));

        // Background spawn + AgentWait round-trip
        let bg = spawn
            .execute(
                json!({ "agent": "Verifier", "prompt": "Verify output", "background": true }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        let task_id = bg.structured_result.unwrap()["task_id"]
            .as_str()
            .unwrap()
            .to_string();
        let wait = session.tools().get("AgentWait").unwrap();
        let waited = wait
            .execute(json!({ "task_id": task_id }), &ctx, noop_update_sink())
            .await
            .unwrap();
        assert!(waited.content_for_llm.contains("Found 3 matching files."));
    }

    #[tokio::test]
    async fn subagent_spawn_uses_custom_child_event_sink_and_link_callback() {
        use flint_kernel::KernelEvent;
        use std::sync::Mutex;

        struct RecordingSink {
            events: Arc<Mutex<Vec<KernelEvent>>>,
        }

        impl EventSinkPort for RecordingSink {
            fn emit(&self, event: KernelEvent) {
                self.events.lock().unwrap().push(event);
            }
        }

        let app = Router::new().route(
            "/v1/chat/completions",
            post(|| async {
                Json(json!({
                    "id": "sub_2",
                    "model": "mock-fast",
                    "choices": [{
                        "index": 0,
                        "message": { "role": "assistant", "content": "Child event sink verified." },
                        "finish_reason": "stop"
                    }],
                    "usage": { "prompt_tokens": 30, "completion_tokens": 6 }
                }))
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = tempfile::tempdir().unwrap();
        let mut cfg = KernelConfig::default();
        cfg.provider = ProviderKind::OpenAiChat;
        cfg.model = "mock-fast".into();
        cfg.api_base = format!("http://{addr}/v1");
        cfg.stream = false;
        cfg.workdir = dir.path().to_path_buf();

        let ports = HostPorts::local_default(dir.path());
        let session = KernelSession::open(
            dir.path().join("parent-sink"),
            "standard",
            "",
            cfg.clone(),
            ports.clone(),
        )
        .unwrap();

        let factory_calls: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let recorded_events: Arc<Mutex<Vec<KernelEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let linked_records: Arc<Mutex<Vec<SubagentLinkInfo>>> = Arc::new(Mutex::new(Vec::new()));

        let factory_calls_clone = Arc::clone(&factory_calls);
        let recorded_events_clone = Arc::clone(&recorded_events);
        let linked_records_clone = Arc::clone(&linked_records);

        let ext = Arc::new(
            SubagentExtension::for_workspace(dir.path().to_path_buf())
                .with_child_event_sink_factory(Arc::new(move |link, prompt| {
                    assert_eq!(prompt, "Check child event sink");
                    factory_calls_clone
                        .lock()
                        .unwrap()
                        .push((link.parent_session_id.clone(), link.child_session_id.clone()));
                    Arc::new(RecordingSink {
                        events: Arc::clone(&recorded_events_clone),
                    })
                }))
                .with_on_session_linked(Arc::new(move |info| {
                    linked_records_clone.lock().unwrap().push(info);
                })),
        );

        let scope = ScopeId::new();
        session
            .extensions()
            .mount(
                scope,
                ext,
                session.tools(),
                session.session_id(),
                &session.session_dir().to_path_buf(),
                &cfg,
                &ports,
            )
            .await
            .unwrap();

        let ctx = ToolCtx {
            session_id: session.session_id().to_string(),
            session_dir: session.session_dir().to_path_buf(),
            turn_id: "turn_parent_1".into(),
            call_id: "call_spawn_1".into(),
            config: Arc::new(cfg),
            ports,
            cancel: CancellationToken::new(),
        };

        let spawn = session.tools().get("AgentSpawn").unwrap();
        let out = spawn
            .execute(
                json!({ "agent": "Explore", "prompt": "Check child event sink" }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();

        assert!(!out.is_error);
        assert!(out.content_for_llm.contains("Child event sink verified."));
        let child_sid = out
            .structured_result
            .as_ref()
            .and_then(|v| v.get("child_session_id"))
            .and_then(Value::as_str)
            .expect("child_session_id in structured_result")
            .to_string();

        let calls = factory_calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, session.session_id());
        assert_eq!(calls[0].1, child_sid);

        let links = linked_records.lock().unwrap();
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].parent_session_id, session.session_id());
        assert_eq!(links[0].parent_turn_id, "turn_parent_1");
        assert_eq!(links[0].parent_tool_call_id, "call_spawn_1");
        assert_eq!(links[0].child_session_id, child_sid);
        assert_eq!(links[0].agent_type, "Explore");
        assert_eq!(links[0].model_id, "mock-fast");
        assert_eq!(links[0].background_task_id, None);
        assert!(SubagentLinkInfo::is_kernel_child_id(&child_sid));
        let nested = ctx.session_dir.join("subagents").join(&child_sid);
        assert!(nested.join("session.jsonl").is_file());
        let meta: Value = serde_json::from_slice(&std::fs::read(nested.join("metadata.json")).unwrap()).unwrap();
        assert_eq!(meta["sessionKind"], "subagent");
        assert_eq!(meta["relationship"], links[0].relationship());

        let events = recorded_events.lock().unwrap();
        assert!(
            events.iter().any(|ev| matches!(
                ev,
                KernelEvent::TurnStarted { session_id, .. } if session_id == &child_sid
            )),
            "expected TurnStarted event for child session {child_sid}, got {events:?}"
        );
        assert!(
            events.iter().any(|ev| matches!(
                ev,
                KernelEvent::TurnCompleted { session_id, .. } if session_id == &child_sid
            )),
            "expected TurnCompleted event for child session {child_sid}, got {events:?}"
        );
    }

    #[tokio::test]
    async fn readonly_and_allowlist_filters_exclude_mutating_subagents() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = KernelConfig {
            workdir: dir.path().to_path_buf(),
            ..Default::default()
        };
        let ports = HostPorts::local_default(dir.path());
        let session_dir = dir.path().join("sess");
        let session = KernelSession::open(&session_dir, "plan", "", cfg.clone(), ports.clone())
            .unwrap();
        let scope = ScopeId::new();
        let ext = Arc::new(
            SubagentExtension::for_workspace(dir.path().to_path_buf())
                .with_readonly_only(true)
                .with_allowed_agents(["Explore", "GeneralPurpose", "SwarmPlanner"]),
        );
        session
            .extensions()
            .mount(
                scope,
                ext,
                session.tools(),
                session.session_id(),
                &session_dir,
                session.config(),
                session.ports(),
            )
            .await
            .unwrap();

        let ctx = ToolCtx {
            session_id: session.session_id().to_string(),
            session_dir,
            turn_id: "t1".into(),
            call_id: "c1".into(),
            config: Arc::new(cfg),
            ports,
            cancel: CancellationToken::new(),
        };

        let list_out = session
            .tools()
            .get("AgentList")
            .unwrap()
            .execute(json!({}), &ctx, noop_update_sink())
            .await
            .unwrap();
        assert!(list_out.content_for_llm.contains("Explore"));
        assert!(list_out.content_for_llm.contains("SwarmPlanner"));
        assert!(!list_out.content_for_llm.contains("GeneralPurpose"));
        assert!(!list_out.content_for_llm.contains("SwarmWorker"));

        let spawn_out = session
            .tools()
            .get("AgentSpawn")
            .unwrap()
            .execute(
                json!({ "agent": "GeneralPurpose", "prompt": "try to edit" }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(spawn_out.is_error);
        assert!(spawn_out.content_for_llm.contains("Unknown subagent"));
    }

    #[tokio::test]
    async fn batch_agent_wait_and_single_task_interrupt_work_without_cancelling_parent() {
        let mut h = GatedChildren::new().await;
        let spawn = AgentSpawnTool {
            state: h.state.clone(),
        };
        let wait = AgentWaitTool {
            state: h.state.clone(),
        };
        let interrupt = AgentInterruptTool {
            state: h.state.clone(),
        };

        let mut spawned = Vec::new();
        for _ in 0..3 {
            let out = spawn
                .execute(
                    json!({ "agent": "Explore", "prompt": "scout", "background": true }),
                    &h.ctx,
                    noop_update_sink(),
                )
                .await
                .unwrap();
            let res = out.structured_result.unwrap();
            assert_eq!(res["status"], "started");
            assert_eq!(res["bg_task_id"], res["task_id"]);
            assert_eq!(res["agent_type"], "Explore");
            assert!(SubagentLinkInfo::is_kernel_child_id(
                res["child_session_id"].as_str().unwrap()
            ));
            assert_eq!(res["session_id"], res["child_session_id"]);
            spawned.push((
                res["task_id"].as_str().unwrap().to_string(),
                res["child_session_id"].as_str().unwrap().to_string(),
            ));
        }

        // Wait until all 3 child HTTP requests are in flight.
        let r1 = next(&mut h.requests).await;
        let r2 = next(&mut h.requests).await;
        let r3 = next(&mut h.requests).await;

        // Interrupt only the third child; parent stays active.
        let int_out = interrupt
            .execute(json!({ "task_id": spawned[2].0 }), &h.ctx, noop_update_sink())
            .await
            .unwrap();
        assert!(!int_out.is_error);
        let int_res = int_out.structured_result.unwrap();
        assert_eq!(int_res["interrupted_background_tasks"], 1);
        assert_eq!(int_res["child_session_id"], spawned[2].1);
        assert_eq!(next(&mut h.completed).await.1, "cancelled");

        // Release remaining 2 and collect them concurrently in one batch AgentWait.
        let _ = r1.send(());
        let _ = r2.send(());
        let _ = r3.send(());

        let wait_out = wait
            .execute(
                json!({ "task_ids": [spawned[0].0, spawned[1].0] }),
                &h.ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(!wait_out.is_error);
        let wait_res = wait_out.structured_result.unwrap();
        let results = wait_res["results"].as_array().unwrap();
        assert_eq!(results.len(), 2);
        assert_eq!(results[0]["bg_task_id"], spawned[0].0);
        assert_eq!(results[0]["child_session_id"], spawned[0].1);
        assert_eq!(results[1]["bg_task_id"], spawned[1].0);
        assert_eq!(results[1]["child_session_id"], spawned[1].1);
    }

    #[tokio::test]
    async fn resolve_child_config_respects_user_model_override_and_inherit_pin() {
        use flint_kernel::{ModelCatalogEntry, ResolvedModelConfig};

        struct StubCatalog;
        #[async_trait]
        impl ModelCatalogPort for StubCatalog {
            async fn list_models(&self) -> Vec<ModelCatalogEntry> {
                Vec::new()
            }
            async fn default_model_id(&self) -> Option<String> {
                Some("primary-m".into())
            }
            async fn resolve_model(&self, model_id: &str) -> Option<ResolvedModelConfig> {
                Some(ResolvedModelConfig {
                    usage_labels: Default::default(),
                    id: model_id.to_string(),
                    model_name: format!("resolved-{model_id}"),
                    provider: ProviderKind::OpenAiChat,
                    api_base: "http://127.0.0.1/v1".into(),
                    request_url: None,
                    api_key: None,
                    custom_headers: Default::default(),
                    skip_ssl_verify: false,
                    proxy_url: None,
                    proxy_username: None,
                    proxy_password: None,
                    context_window: None,
                    max_output_tokens: None,
                    default_reasoning_effort: None,
                    catalog_request: None,
                })
            }
        }

        let parent = KernelConfig {
            model: "parent-m".into(),
            ..Default::default()
        };
        let specs = crate::presets::subagents::builtin_subagent_specs();
        let spec = |id: &str| specs.iter().find(|spec| spec.id == id).unwrap();
        let cat: Arc<dyn ModelCatalogPort> = Arc::new(StubCatalog);
        let override_custom: SubagentModelOverrideResolver = Arc::new(|id| {
            Box::pin(async move {
                match id.as_str() {
                    "Explore" => Some("user-custom".into()),
                    "Verifier" => Some("inherit".into()),
                    _ => None,
                }
            })
        });

        // 1. User override beats built-in spec.preferred_model ("fast").
        let cfg1 = resolve_child_config(
            &parent,
            spec("Explore"),
            None,
            Some("fast"),
            Some(&override_custom),
            Some(&cat),
        )
        .await;
        assert_eq!(cfg1.model, "resolved-user-custom");

        // 2. Explicit AgentSpawn model_id beats user override.
        let cfg2 = resolve_child_config(
            &parent,
            spec("Explore"),
            Some("explicit-m"),
            Some("fast"),
            Some(&override_custom),
            Some(&cat),
        )
        .await;
        assert_eq!(cfg2.model, "resolved-explicit-m");

        // 3. User override = "inherit" pins parent model, bypassing spec.preferred_model ("fast").
        let cfg3 = resolve_child_config(
            &parent,
            spec("Verifier"),
            None,
            Some("fast"),
            Some(&override_custom),
            Some(&cat),
        )
        .await;
        assert_eq!(cfg3.model, "parent-m");

        // 4. Without override, spec.preferred_model applies.
        let cfg4 = resolve_child_config(
            &parent,
            spec("ReviewJudge"),
            None,
            Some("primary"),
            Some(&override_custom),
            Some(&cat),
        )
        .await;
        assert_eq!(cfg4.model, "resolved-primary");
        assert_eq!(cfg1.max_turns, Some(DEFAULT_SUBAGENT_MAX_TURNS));

        let specialist = spec("ResearchSpecialist");
        let research = resolve_child_config(&parent, specialist, None, None, None, Some(&cat)).await;
        assert_eq!(research.model, "parent-m");
        assert_eq!(research.max_turns, Some(DEFAULT_RESEARCH_MAX_TURNS));
        let tighter_parent = KernelConfig { max_turns: Some(5), ..parent };
        let research = resolve_child_config(&tighter_parent, specialist, None, None, None, None).await;
        assert_eq!(research.max_turns, Some(5));
    }
}

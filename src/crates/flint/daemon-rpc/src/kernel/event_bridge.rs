use super::*;

// ============================================================================
// 2. DaemonEventBridge (1:1 KernelEvent -> FlowChat agentic://* & flint-kernel://*)
// ============================================================================

/// Per-turn metadata supplied by FlowChat callers so `agentic://dialog-turn-started` matches
/// the exact FlowChat contract (`userInput`, `workspacePath`, `workspaceId`, etc.).
#[derive(Debug, Clone, Default)]
pub struct TurnStartMetadata {
    pub user_input: String,
    pub original_user_input: Option<String>,
    pub user_message_metadata: Option<Value>,
    pub workspace_path: Option<String>,
    pub workspace_id: Option<String>,
    pub remote_connection_id: Option<String>,
}

#[derive(Debug, Clone)]
struct ActiveExecCommand {
    exec_session_id: i32,
    command: String,
    workdir: Option<String>,
    started_at_sec: u64,
    tty: bool,
}

#[derive(Default)]
pub(super) struct StreamState {
    pub(super) active_turn_id: String,
    active_history: Option<(crate::sessions::SessionScope, usize)>,
    active_round_id: String,
    active_round_has_tools: bool,
    active_is_subagent: bool,
    active_workspace_id: Option<String>,
    model_name: String,
    pub(super) turn_started_at: Option<Instant>,
    round_started_at: Option<Instant>,
    round_ttft_ms: Option<u64>,
    pending_turn_meta: Option<TurnStartMetadata>,
    /// Snapshot of the running turn's original input, set at `TurnStarted` and
    /// consumed by the `dialog-turn-failed` emitter for started-then-failed turns.
    active_turn_input: Option<(String, TurnStartMetadata)>,
    next_pending_token: u64,
    pub(super) pending_turns: Vec<PendingTurn>,
    active_compression_id: Option<String>,
    deferred_tools: HashMap<String, String>,
    active_exec_commands: HashMap<String, ActiveExecCommand>,
}

pub(super) struct PendingTurn {
    token: u64,
    pub(super) id: Option<String>,
    pub(super) cancelled: bool,
    /// Original user input captured at submission. Used to attribute
    /// `agentic://dialog-turn-failed` back to the real prompt when the kernel
    /// fails a turn before `TurnStarted` (0-round first-packet failures).
    pub(super) turn_input: Option<TurnStartMetadata>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DialogCancelStatus {
    Cancelled,
    AlreadySettled,
    StaleTurn,
}

/// RAII guard tracking an enqueued-but-not-yet-started turn on [`DaemonEventBridge`].
/// Removed automatically when `TurnStarted` fires or when the spawned turn task exits early.
pub(super) struct PendingTurnGuard {
    bridge: Arc<DaemonEventBridge>,
    token: u64,
}

impl Drop for PendingTurnGuard {
    fn drop(&mut self) {
        self.bridge.finish_pending_turn(self.token);
    }
}

fn background_command(params: &Value) -> &str {
    value_str(params, &["command", "cmd"]).unwrap_or_default()
}

#[cfg(test)]
mod command_tests {
    use super::{background_command, normalize_tool_params};
    use serde_json::json;

    #[test]
    fn background_command_prefers_nonblank_command() {
        let params = json!({"command": "pwd", "cmd": "ls"});
        assert_eq!(background_command(&params), "pwd");
        assert_eq!(background_command(&json!({"command": "  ", "cmd": "ls"})), "ls");
    }

    #[test]
    fn deferred_exec_emits_one_command_field() {
        for (command, expected) in [("pwd", "pwd"), ("  ", "ls")] {
            let params = normalize_tool_params(
                "CallDeferredTool",
                Some("ExecCommand"),
                json!({"command": command, "cmd": "ls", "tty": true}),
            );
            assert_eq!(params["args"], json!({"cmd": expected, "tty": true}));
            assert_eq!(background_command(&params["args"]), expected);
        }
    }
}

fn normalize_tool_params(
    tool_name: &str,
    effective_tool_name: Option<&str>,
    mut input: Value,
) -> Value {
    let effective = effective_tool_name
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if tool_name == "CallDeferredTool" {
        if let Some(eff) = effective {
            let already_wrapped = input.as_object().is_some_and(|obj| {
                obj.get("tool_name")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty())
                    && obj.get("args").is_some_and(Value::is_object)
            });
            if !already_wrapped {
                let args = if input.is_object() {
                    input
                } else if input.is_null() {
                    json!({})
                } else {
                    json!({ "value": input })
                };
                input = json!({
                    "tool_name": eff,
                    "args": args,
                });
            }
        }
    }

    crate::sessions::normalize_exec_input(tool_name, &mut input);
    input
}

/// Translates `flint_kernel::KernelEvent` into FlowChat `agentic://*` and `flint-kernel://*`
/// host events published over [`DaemonEventBus`].
pub struct DaemonEventBridge {
    session_id: String,
    publisher: RawEventPublisher,
    pub(super) journal: Option<Arc<openbitfun_agent_runtime::session_event_journal::SessionEventJournal>>,
    subagent_parent_info: Option<SubagentParentInfo>,
    usage_target: Option<(Arc<AiToolsStore>, DaemonEventBus)>,
    pub(super) state: StdMutex<StreamState>,
    pub(super) execution_queue: std::sync::OnceLock<DualInputQueue>,
    history_store: Weak<SessionStore>,
    completion_task: StdMutex<Option<tokio::task::JoinHandle<()>>>,
}

impl DaemonEventBridge {
    pub fn new(session_id: impl Into<String>, event_bus: DaemonEventBus) -> Self {
        let publisher: RawEventPublisher = Arc::new(move |event_name, payload| {
            event_bus.emit(event_name, payload);
        });
        Self::with_publisher(session_id, publisher)
    }

    pub fn with_publisher(session_id: impl Into<String>, publisher: RawEventPublisher) -> Self {
        Self {
            session_id: session_id.into(),
            publisher,
            journal: None,
            subagent_parent_info: None,
            usage_target: None,
            state: StdMutex::new(StreamState::default()),
            execution_queue: Default::default(),
            history_store: Weak::new(),
            completion_task: Default::default(),
        }
    }

    pub fn with_publisher_and_journal(
        session_id: impl Into<String>,
        publisher: RawEventPublisher,
        journal: Arc<openbitfun_agent_runtime::session_event_journal::SessionEventJournal>,
    ) -> Self {
        Self {
            session_id: session_id.into(),
            publisher,
            journal: Some(journal),
            subagent_parent_info: None,
            usage_target: None,
            state: StdMutex::new(StreamState::default()),
            execution_queue: Default::default(),
            history_store: Weak::new(),
            completion_task: Default::default(),
        }
    }

    pub(super) async fn flush_completion(&self) {
        let task = self.completion_task.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(task) = task {
            if let Err(err) = task.await {
                log::warn!("Native turn completion task failed: {err}");
            }
        }
    }

    pub(super) fn with_history_store(mut self, store: &Arc<SessionStore>) -> Self {
        self.history_store = Arc::downgrade(store);
        self
    }

    pub(super) fn with_usage_store(mut self, store: Option<&Arc<AiToolsStore>>, events: DaemonEventBus) -> Self {
        self.usage_target = store.map(|s| (Arc::clone(s), events));
        self
    }

    pub fn with_subagent_parent(mut self, parent: SubagentParentInfo) -> Self {
        self.subagent_parent_info = Some(parent);
        self
    }

    fn subagent_parent_json(&self) -> Value {
        self.subagent_parent_info
            .as_ref()
            .and_then(|info| serde_json::to_value(info).ok())
            .unwrap_or(Value::Null)
    }

    fn is_subagent(&self) -> bool {
        self.subagent_parent_info.is_some() || crate::sessions::is_internal_runtime_session_id(&self.session_id)
    }

    pub fn emit_raw_event(&self, event_name: &str, payload: Value) {
        self.emit_raw(event_name, payload);
    }

    pub fn set_next_turn_metadata(&self, meta: TurnStartMetadata) {
        if let Ok(mut st) = self.state.lock() {
            st.pending_turn_meta = Some(meta);
        }
    }

    pub fn active_turn_id(&self) -> Option<String> {
        let st = self.state.lock().ok()?;
        let id = st.active_turn_id.trim();
        if !id.is_empty() {
            return Some(id.to_string());
        }
        st.pending_turns
            .first()
            .and_then(|p| p.id.clone())
    }

    // Compare and signal while holding the same lock that publishes start/settle.
    // Never bump the session cancel epoch for a targeted stop: another submit may
    // already have captured that epoch while waiting for the executor mutex.
    pub(super) fn cancel_if_current(&self, turn: &str, on_active: impl FnOnce()) -> DialogCancelStatus {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !st.active_turn_id.is_empty() {
            if st.active_turn_id != turn {
                return DialogCancelStatus::StaleTurn;
            }
            if let Some(queue) = self.execution_queue.get() {
                queue.current_token().cancel();
            }
            on_active();
        } else if let Some(p) = st.pending_turns.first_mut() {
            if p.id.as_deref() != Some(turn) {
                return DialogCancelStatus::StaleTurn;
            }
            p.cancelled = true;
        } else {
            return DialogCancelStatus::AlreadySettled;
        }
        DialogCancelStatus::Cancelled
    }

    pub fn active_round_id(&self) -> Option<String> {
        let st = self.state.lock().ok()?;
        let id = st.active_round_id.trim();
        (!id.is_empty()).then(|| id.to_string())
    }

    pub fn active_workspace_id(&self) -> Option<String> {
        let st = self.state.lock().ok()?;
        st.active_workspace_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
    }

    pub fn is_turn_active(&self) -> bool {
        self.state
            .lock()
            .ok()
            .is_some_and(|st| st.turn_started_at.is_some() || !st.pending_turns.is_empty())
    }

    pub(super) fn begin_pending_turn(self: &Arc<Self>, turn_id: Option<&str>) -> PendingTurnGuard {
        let token = if let Ok(mut st) = self.state.lock() {
            let tok = st.next_pending_token;
            st.next_pending_token = st.next_pending_token.saturating_add(1);
            let tid = turn_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            // Bind the admission metadata to THIS turn: `set_next_turn_metadata`
            // is called immediately before submission, so whatever is pending
            // belongs to the turn admitted here. Keeping it per-entry prevents a
            // queued later turn's input from being misattributed when this turn
            // fails before `TurnStarted`.
            let turn_input = st.pending_turn_meta.take();
            st.pending_turns.push(PendingTurn { token: tok, id: tid, cancelled: false, turn_input });
            tok
        } else {
            0
        };
        PendingTurnGuard {
            bridge: Arc::clone(self),
            token,
        }
    }

    fn finish_pending_turn(&self, token: u64) {
        if let Ok(mut st) = self.state.lock() {
            st.pending_turns.retain(|p| p.token != token);
        }
    }

    pub(super) fn emit_cancelled_before_start(&self, turn_id: &str) {
        let effective_sid = self.session_id.clone();
        self.emit_raw(
            "agentic://dialog-turn-cancelled",
            json!({ "sessionId": effective_sid, "turnId": turn_id }),
        );
        self.emit_raw(
            "agentic://session-state-changed",
            json!({ "sessionId": effective_sid, "newState": "Idle" }),
        );
        self.emit_raw(
            "agentic://session-history-changed",
            json!({ "sessionId": effective_sid, "settledTurnId": turn_id }),
        );
    }

    fn emit_idle_and_history(&self, turn_id: &str) {
        self.emit_raw(
            "agentic://session-state-changed",
            json!({ "sessionId": self.session_id, "newState": "Idle" }),
        );
        self.emit_raw(
            "agentic://session-history-changed",
            json!({ "sessionId": self.session_id, "settledTurnId": turn_id }),
        );
    }

    fn emit_raw(&self, event_name: &str, mut payload: Value) {
        if let Some(journal) = self.journal.as_ref() {
            if let Some(agentic) = kernel_payload_to_agentic_event(event_name, &payload) {
                if let Some(cursor) = journal.record(&agentic) {
                    openbitfun_agent_runtime::session_event_journal::attach_session_event_cursor(
                        &mut payload,
                        cursor,
                    );
                }
            }
        }
        (self.publisher)(event_name, payload);
    }
}

pub(crate) fn kernel_payload_to_agentic_event(
    event_name: &str,
    payload: &Value,
) -> Option<openbitfun_events::AgenticEvent> {
    use openbitfun_events::AgenticEvent;
    let session_id = payload.get("sessionId").and_then(Value::as_str)?.to_string();
    let turn_id = payload.get("turnId").and_then(Value::as_str)?.to_string();
    match event_name {
        "agentic://context-compression-started" => Some(AgenticEvent::ContextCompressionStarted {
            session_id, turn_id, compression_id: payload["compressionId"].as_str()?.into(),
            trigger: payload["trigger"].as_str()?.into(), tokens_before: payload["tokensBefore"].as_u64()? as usize,
            context_window: payload["contextWindow"].as_u64()? as usize,
        }),
        "agentic://context-compression-progress" => Some(AgenticEvent::ContextCompressionProgress {
            session_id, turn_id, compression_id: payload["compressionId"].as_str()?.into(), stage:payload["stage"].as_str()?.into(),
        }),
        "agentic://context-compression-completed" => Some(AgenticEvent::ContextCompressionCompleted {
            session_id, turn_id, compression_id: payload["compressionId"].as_str()?.into(),
            compression_count: payload["compressionCount"].as_u64()? as usize, tokens_before: payload["tokensBefore"].as_u64()? as usize,
            tokens_after: payload["tokensAfter"].as_u64()? as usize, compression_ratio: payload["compressionRatio"].as_f64()?,
            duration_ms: payload["durationMs"].as_u64()?, has_summary: payload["hasSummary"].as_bool()?,
            summary_source: payload["summarySource"].as_str()?.into(), summary_content: payload["summaryContent"].as_str().map(str::to_owned),
            applied: payload["applied"].as_bool()?,
        }),
        "agentic://context-compression-failed" => Some(AgenticEvent::ContextCompressionFailed {
            session_id, turn_id, compression_id: payload["compressionId"].as_str()?.into(), error: payload["error"].as_str()?.into(),
        }),
        "agentic://token-usage-updated" => Some(AgenticEvent::TokenUsageUpdated {
            session_id, turn_id, model_config_id: payload["modelConfigId"].as_str().unwrap_or_default().into(),
            effective_model_name: payload["effectiveModelName"].as_str()?.into(),
            input_tokens: payload["inputTokens"].as_u64()? as usize, output_tokens: payload["outputTokens"].as_u64().map(|t| t as usize),
            total_tokens: payload["totalTokens"].as_u64()? as usize, max_context_tokens: payload["maxContextTokens"].as_u64().map(|t| t as usize),
            cached_tokens: payload["cachedTokens"].as_u64().map(|t| t as usize), is_subagent: payload["isSubagent"].as_bool().unwrap_or(false),
            token_details: payload.get("tokenDetails").cloned(),
        }),
        "agentic://dialog-turn-started" => Some(AgenticEvent::DialogTurnStarted {
            session_id,
            turn_id,
            turn_index: payload
                .get("turnIndex")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize,
            user_input: payload
                .get("userInput")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            original_user_input: payload
                .get("originalUserInput")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            user_message_metadata: payload.get("userMessageMetadata").cloned(),
            session_binding: None,
        }),
        "agentic://model-round-started" => Some(AgenticEvent::ModelRoundStarted {
            session_id,
            turn_id,
            round_id: payload.get("roundId").and_then(Value::as_str)?.to_string(),
            round_group_id: payload
                .get("roundGroupId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            round_index: payload
                .get("roundIndex")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize,
            model_config_id: payload
                .get("modelConfigId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            effective_model_name: payload
                .get("effectiveModelName")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            routing: None,
        }),
        "agentic://text-chunk" => {
            let round_id = payload.get("roundId").and_then(Value::as_str)?.to_string();
            if payload.get("contentType").and_then(Value::as_str) == Some("thinking") {
                Some(AgenticEvent::ThinkingChunk {
                    session_id,
                    turn_id,
                    round_id,
                    attempt_id: None,
                    attempt_index: None,
                    content: payload
                        .get("text")
                        .or_else(|| payload.get("content"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    reasoning_kind: None,
                    is_end: payload
                        .get("isThinkingEnd")
                        .or_else(|| payload.get("isEnd"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                })
            } else {
                Some(AgenticEvent::TextChunk {
                    session_id,
                    turn_id,
                    round_id,
                    attempt_id: None,
                    attempt_index: None,
                    text: payload
                        .get("text")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                })
            }
        }
        "agentic://thinking-chunk" => Some(AgenticEvent::ThinkingChunk {
            session_id,
            turn_id,
            round_id: payload.get("roundId").and_then(Value::as_str)?.to_string(),
            attempt_id: None,
            attempt_index: None,
            content: payload
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            reasoning_kind: None,
            is_end: payload
                .get("isEnd")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        }),
        "agentic://tool-event" => {
            let round_id = payload.get("roundId").and_then(Value::as_str)?.to_string();
            let tool_event_val = payload.get("toolEvent")?.clone();
            let tool_event: openbitfun_events::ToolEventData =
                serde_json::from_value(tool_event_val).ok()?;
            Some(AgenticEvent::ToolEvent {
                session_id,
                turn_id,
                round_id,
                attempt_id: None,
                attempt_index: None,
                tool_event,
            })
        }
        "agentic://model-round-attempt-superseded" => {
            let round_id = payload.get("roundId").and_then(Value::as_str)?.to_string();
            let diagnostic_val = payload.get("diagnostic")?.clone();
            let diagnostic: openbitfun_events::ModelRoundAttemptDiagnostic =
                serde_json::from_value(diagnostic_val).ok()?;
            Some(AgenticEvent::ModelRoundAttemptSuperseded {
                session_id,
                turn_id,
                round_id,
                diagnostic,
            })
        }
        "agentic://model-round-completed" => Some(AgenticEvent::ModelRoundCompleted {
            session_id,
            turn_id,
            round_id: payload.get("roundId").and_then(Value::as_str)?.to_string(),
            has_tool_calls: payload
                .get("hasToolCalls")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            duration_ms: payload.get("durationMs").and_then(Value::as_u64),
            provider_id: payload
                .get("providerId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            model_config_id: payload
                .get("modelConfigId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            effective_model_name: payload
                .get("effectiveModelName")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            first_chunk_ms: payload.get("firstChunkMs").and_then(Value::as_u64),
            first_visible_output_ms: payload.get("firstVisibleOutputMs").and_then(Value::as_u64),
            stream_duration_ms: payload.get("streamDurationMs").and_then(Value::as_u64),
            ttft_ms: payload.get("ttftMs").and_then(Value::as_u64),
            attempt_count: None,
            failure_category: None,
            token_details: None,
        }),
        "agentic://dialog-turn-completed" => Some(AgenticEvent::DialogTurnCompleted {
            session_id,
            turn_id,
            total_rounds: payload
                .get("totalRounds")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize,
            total_tools: payload
                .get("totalTools")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize,
            duration_ms: payload
                .get("durationMs")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            partial_recovery_reason: None,
            success: payload.get("success").and_then(Value::as_bool),
            finish_reason: payload.get("finishReason").and_then(Value::as_str).map(str::to_owned),
            has_final_response: payload.get("hasFinalResponse").and_then(Value::as_bool),
            background_delivery: None,
        }),
        "agentic://dialog-turn-cancelled" => Some(AgenticEvent::DialogTurnCancelled {
            session_id,
            turn_id,
        }),
        "agentic://dialog-turn-failed" => Some(AgenticEvent::DialogTurnFailed {
            session_id,
            turn_id,
            error: payload
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("Unknown error")
                .to_string(),
            error_category: None,
            error_detail: None,
        }),
        _ => None,
    }
}

#[async_trait]
impl EventSinkPort for DaemonEventBridge {
    async fn record_model_usage(&self, receipt: flint_kernel::ports::ModelCallUsage<'_>) {
        let Some((store, events)) = &self.usage_target else { return };
        let usage = receipt.tokens;
        let Some(total_tokens) = usage.total_tokens else { return };
        let (workspace, child) = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            (st.active_workspace_id.clone(), st.active_is_subagent)
        };
        let labels = receipt.labels;
        let provider = labels.provider_name.as_deref().unwrap_or(receipt.provider.as_str());
        let key = format!("kernel:{}", receipt.request_id);
        let record = StoredTokenUsageRecord {
            id: key.clone(),
            request_id: Some(key),
            session_id: self.session_id.clone(),
            turn_id: receipt.turn_id.to_owned(),
            timestamp: chrono::Utc::now(),
            workspace_id: receipt.workspace_id.map(str::to_owned).or(workspace),
            assistant_id: receipt.assistant_id.map(str::to_owned),
            is_subagent: child || receipt.is_subagent,
            model_config_id: receipt.model_config_id.unwrap_or_default().to_owned(),
            effective_model_name: receipt.effective_model_name,
            response_model: receipt.response_model.map(str::to_owned),
            provider_name: Some(provider.to_owned()),
            channel_name: labels.channel_name.clone(),
            group: labels.group.clone().or_else(|| Some(provider.to_owned())),
            provider_instance_id: labels.provider_instance_id.clone(),
            endpoint: receipt.endpoint,
            protocol: Some(receipt.provider.as_str().into()),
            engine_kind: Some("flint-kernel".into()),
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            total_tokens,
            cached_tokens: usage.cached_tokens,
            cached_tokens_available: usage.cached_tokens_available,
            cache_reported_input_tokens: usage.cached_tokens_available.then_some(usage.input_tokens),
            cache_input_semantics: usage
                .cached_tokens_available
                .then_some(crate::ai_tools::CacheInputSemantics::Inclusive),
            cache_write_tokens: usage.cache_write_tokens,
            ..Default::default()
        };
        // No bridge lock across I/O. The store runs disk work on the blocking pool;
        // settle it before publishing terminal events, without failing the model turn.
        if let Err(error) = store.record_token_usage_entry(record, Some(events)).await {
            log::warn!("Native token receipt could not be persisted for {}: {error}", self.session_id);
        }
    }

    fn emit(&self, event: KernelEvent) {
        let Ok(mut st) = self.state.lock() else {
            return;
        };

        match event {
            KernelEvent::TurnStarted {
                manual_compaction,
                session_id: _,
                turn_id,
                turn_index,
            } => {
                // Always emit under the canonical FlowChat session ID owned by this bridge
                // (never a kernel-internal meta UUID) and convert 1-based kernel turn counters
                // to FlowChat's 0-based `turnIndex` storage convention.
                let effective_sid = self.session_id.clone();
                let zero_based_turn_index = turn_index.saturating_sub(1);
                let mut admitted_input: Option<TurnStartMetadata> = None;
                if let Some(i) = st.pending_turns.iter().position(|p| p.id.as_deref() == Some(&turn_id)) {
                    let mut removed = st.pending_turns.remove(i);
                    admitted_input = removed.turn_input.take();
                    if removed.cancelled {
                        if let Some(queue) = self.execution_queue.get() { queue.current_token().cancel(); }
                    }
                }
                st.active_turn_id = turn_id.clone();
                st.active_round_id.clear();
                st.active_round_has_tools = false;
                st.turn_started_at = Some(Instant::now());
                st.round_started_at = None;
                st.round_ttft_ms = None;
                st.active_compression_id = None;
                st.deferred_tools.clear();
                st.active_exec_commands.clear();
                let meta = if manual_compaction {
                    TurnStartMetadata {
                        user_input: "/compact".to_string(),
                        user_message_metadata: Some(json!({ "kind": "manual_compaction" })),
                        ..Default::default()
                    }
                } else {
                    admitted_input
                        // Child bridges set admission metadata without going
                        // through `begin_pending_turn`; keep the unbound slot as
                        // the fallback.
                        .or_else(|| st.pending_turn_meta.take())
                        .unwrap_or_default()
                };
                st.active_turn_input = Some((turn_id.clone(), meta.clone()));
                st.active_is_subagent = self.is_subagent()
                    || meta.user_message_metadata.as_ref()
                        .and_then(|m| m.pointer("/sessionRelationship/kind"))
                        .and_then(Value::as_str) == Some("subagent");
                if meta.workspace_id.is_some() {
                    st.active_workspace_id = meta.workspace_id.clone();
                }
                st.active_history = usize::try_from(zero_based_turn_index).ok().map(|index| {
                    let scope = crate::sessions::SessionScope {
                        workspace_id: st.active_workspace_id.clone(),
                        workspace_path: meta.workspace_path.clone(),
                        remote_connection_id: meta.remote_connection_id.clone(),
                        ..Default::default()
                    };
                    (scope, index)
                });
                if let (Some(store), Some((scope, index @ 1..))) =
                    (self.history_store.upgrade(), st.active_history.clone())
                {
                    let (sid, tid) = (effective_sid.clone(), turn_id.clone());
                    tokio::spawn(async move {
                        if let Err(err) = store.repair_before_turn(scope, sid, tid, index).await {
                            log::warn!("Could not reconcile previous turn at startup: {err}");
                        }
                    });
                }
                self.emit_raw(
                    "agentic://dialog-turn-started",
                    json!({
                        "sessionId": effective_sid,
                        "turnId": turn_id,
                        "turnIndex": zero_based_turn_index,
                        "userInput": meta.user_input,
                        "originalUserInput": meta.original_user_input,
                        "userMessageMetadata": meta.user_message_metadata,
                        "workspacePath": meta.workspace_path,
                        "workspaceId": meta.workspace_id,
                        "remoteConnectionId": meta.remote_connection_id,
                        "subagentParentInfo": self.subagent_parent_json(),
                    }),
                );
                self.emit_raw(
                    "agentic://session-state-changed",
                    json!({
                        "sessionId": effective_sid,
                        "newState": "Processing",
                    }),
                );
            }
            KernelEvent::ModelRoundStarted {
                turn_id,
                round_index,
                model,
                ..
            } => {
                if !st.active_round_id.is_empty() {
                    let duration_ms = st
                        .round_started_at
                        .map(|t| t.elapsed().as_millis() as u64);
                    self.emit_raw(
                        "agentic://model-round-completed",
                        json!({
                            "sessionId": self.session_id,
                            "turnId": st.active_turn_id,
                            "roundId": st.active_round_id,
                            "hasToolCalls": st.active_round_has_tools,
                            "effectiveModelName": st.model_name,
                            "durationMs": duration_ms,
                            "ttftMs": st.round_ttft_ms,
                            "subagentParentInfo": self.subagent_parent_json(),
                        }),
                    );
                }
                let round_id = format!("{turn_id}_r{round_index}");
                st.active_turn_id = turn_id.clone();
                st.active_round_id = round_id.clone();
                st.active_round_has_tools = false;
                st.model_name = model.clone();
                st.round_started_at = Some(Instant::now());
                st.round_ttft_ms = None;
                self.emit_raw(
                    "agentic://model-round-started",
                    json!({
                        "sessionId": self.session_id,
                        "turnId": turn_id,
                        "roundId": round_id,
                        "roundIndex": round_index,
                        "effectiveModelName": model,
                        "subagentParentInfo": self.subagent_parent_json(),
                    }),
                );
            }
            KernelEvent::Stream(stream_ev) => match stream_ev {
                StreamEvent::TextDelta(text) => {
                    if st.round_ttft_ms.is_none() {
                        st.round_ttft_ms = st
                            .round_started_at
                            .map(|t| t.elapsed().as_millis() as u64);
                    }
                    self.emit_raw(
                        "agentic://text-chunk",
                        json!({
                            "sessionId": self.session_id,
                            "turnId": st.active_turn_id,
                            "roundId": st.active_round_id,
                            "text": text,
                            "subagentParentInfo": self.subagent_parent_json(),
                        }),
                    );
                }
                StreamEvent::ReasoningDelta(text) => {
                    if st.round_ttft_ms.is_none() {
                        st.round_ttft_ms = st
                            .round_started_at
                            .map(|t| t.elapsed().as_millis() as u64);
                    }
                    self.emit_raw(
                        "agentic://text-chunk",
                        json!({
                            "sessionId": self.session_id,
                            "turnId": st.active_turn_id,
                            "roundId": st.active_round_id,
                            "text": text,
                            "contentType": "thinking",
                            "isThinkingEnd": false,
                            "subagentParentInfo": self.subagent_parent_json(),
                        }),
                    );
                }
                StreamEvent::ReasoningPartDone => {
                    self.emit_raw(
                        "agentic://text-chunk",
                        json!({
                            "sessionId": self.session_id,
                            "turnId": st.active_turn_id,
                            "roundId": st.active_round_id,
                            "text": "",
                            "contentType": "thinking",
                            "isThinkingEnd": true,
                            "subagentParentInfo": self.subagent_parent_json(),
                        }),
                    );
                }
                StreamEvent::Waiting { phase, waited_ms } => {
                    // Gentle wait heartbeat: let the host show "still waiting"
                    // instead of a frozen UI during a silent upstream.
                    self.emit_raw(
                        "agentic://stream-waiting",
                        json!({
                            "sessionId": self.session_id,
                            "turnId": st.active_turn_id,
                            "roundId": st.active_round_id,
                            "phase": phase.as_str(),
                            "waitedMs": waited_ms,
                            "subagentParentInfo": self.subagent_parent_json(),
                        }),
                    );
                }
                _ => {}
            },
            KernelEvent::ToolStarted {
                call_id,
                tool_name,
                effective_tool_name,
                input,
                ..
            } => {
                st.active_round_has_tools = true;
                if tool_name == "CallDeferredTool" {
                    if let Some(eff) = effective_tool_name
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        st.deferred_tools.insert(call_id.clone(), eff.to_string());
                    }
                }
                let normalized_params =
                    normalize_tool_params(&tool_name, effective_tool_name.as_deref(), input);
                let target_tool = effective_tool_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(tool_name.as_str());
                let bg_exec_started = if matches!(target_tool, "ExecCommand" | "Bash") {
                    let exec_params = if tool_name == "CallDeferredTool" {
                        &normalized_params["args"]
                    } else {
                        &normalized_params
                    };
                    let cmd_str = background_command(exec_params).to_string();
                    let workdir = value_str(exec_params, &["workdir", "cwd"])
                        .map(ToString::to_string);
                    let tty = value_bool(exec_params, &["tty"]).unwrap_or(false);
                    let started_at_sec = now_unix_secs();
                    let exec_session_id =
                        EXEC_COMMAND_SESSION_SEQ.fetch_add(1, Ordering::Relaxed);
                    let entry = ActiveExecCommand {
                        exec_session_id,
                        command: cmd_str.clone(),
                        workdir: workdir.clone(),
                        started_at_sec,
                        tty,
                    };
                    st.active_exec_commands.insert(call_id.clone(), entry);
                    Some(BackgroundCommandLifecycleInfo {
                        agent_session_id: Some(self.session_id.clone()),
                        exec_session_id,
                        command: cmd_str,
                        workdir,
                        remote: false,
                        tty,
                        status: "running".to_string(),
                        exit_code: None,
                        started_at: started_at_sec,
                        ended_at: None,
                        timestamp: started_at_sec,
                    })
                } else {
                    None
                };
                self.emit_raw(
                    "agentic://tool-event",
                    json!({
                        "sessionId": self.session_id,
                        "turnId": st.active_turn_id,
                        "roundId": st.active_round_id,
                        "toolEvent": {
                            "event_type": "Started",
                            "tool_id": call_id,
                            "tool_name": tool_name,
                            "effective_tool_name": effective_tool_name,
                            "params": normalized_params,
                        },
                        "subagentParentInfo": self.subagent_parent_json(),
                    }),
                );
                if let Some(info) = bg_exec_started {
                    if let Ok(payload) = serde_json::to_value(info) {
                        self.emit_raw("backend-event-backgroundcommandlifecycle", payload);
                    }
                }
            }
            KernelEvent::ToolProgress {
                call_id,
                tool_name,
                message,
                percentage,
            } => {
                let (wire_tool_name, effective_tool_name) =
                    if let Some(eff) = st.deferred_tools.get(&call_id).cloned() {
                        ("CallDeferredTool".to_string(), Some(eff))
                    } else {
                        (tool_name, None)
                    };
                self.emit_raw(
                    "agentic://tool-event",
                    json!({
                        "sessionId": self.session_id,
                        "turnId": st.active_turn_id,
                        "roundId": st.active_round_id,
                        "toolEvent": {
                            "event_type": "Progress",
                            "tool_id": call_id,
                            "tool_name": wire_tool_name,
                            "effective_tool_name": effective_tool_name,
                            "message": message,
                            "percentage": percentage.unwrap_or(0.0),
                        },
                        "subagentParentInfo": self.subagent_parent_json(),
                    }),
                );
            }
            KernelEvent::ToolStreamChunk {
                call_id,
                tool_name,
                data,
            } => {
                let (wire_tool_name, effective_tool_name) =
                    if let Some(eff) = st.deferred_tools.get(&call_id).cloned() {
                        ("CallDeferredTool".to_string(), Some(eff))
                    } else {
                        (tool_name, None)
                    };
                self.emit_raw(
                    "agentic://tool-event",
                    json!({
                        "sessionId": self.session_id,
                        "turnId": st.active_turn_id,
                        "roundId": st.active_round_id,
                        "toolEvent": {
                            "event_type": "StreamChunk",
                            "tool_id": call_id,
                            "tool_name": wire_tool_name,
                            "effective_tool_name": effective_tool_name,
                            "data": data,
                        },
                        "subagentParentInfo": self.subagent_parent_json(),
                    }),
                );
            }
            KernelEvent::ToolCompleted {
                call_id,
                tool_name,
                effective_tool_name,
                duration_ms,
                result_text,
                structured_result,
                blocked,
                is_error,
                ..
            } => {
                let tracked_eff = st.deferred_tools.remove(&call_id);
                let resolved_effective_name = effective_tool_name.or(tracked_eff);
                let bg_exec_completed = st.active_exec_commands.remove(&call_id).map(|active| {
                    let ended_at_sec = now_unix_secs();
                    let exit_code = structured_result
                        .as_ref()
                        .and_then(|res| {
                            res.get("exit_code")
                                .or_else(|| res.get("exitCode"))
                                .and_then(Value::as_i64)
                        })
                        .and_then(|v| i32::try_from(v).ok());
                    let cancelled = structured_result
                        .as_ref()
                        .and_then(|res| res.get("cancelled").and_then(Value::as_bool))
                        .unwrap_or(false);
                    let timed_out = structured_result
                        .as_ref()
                        .and_then(|res| {
                            res.get("timed_out")
                                .or_else(|| res.get("timedOut"))
                                .and_then(Value::as_bool)
                        })
                        .unwrap_or(false);
                    let status = if blocked || cancelled {
                        "cancelled"
                    } else if timed_out {
                        "killed"
                    } else if is_error || exit_code.is_some_and(|code| code != 0) {
                        "failed"
                    } else {
                        "completed"
                    };
                    BackgroundCommandLifecycleInfo {
                        agent_session_id: Some(self.session_id.clone()),
                        exec_session_id: active.exec_session_id,
                        command: active.command,
                        workdir: active.workdir,
                        remote: false,
                        tty: active.tty,
                        status: status.to_string(),
                        exit_code,
                        started_at: active.started_at_sec,
                        ended_at: Some(ended_at_sec),
                        timestamp: ended_at_sec,
                    }
                });
                let tool_event = if blocked {
                    json!({
                        "event_type": "Rejected",
                        "tool_id": call_id,
                        "tool_name": tool_name,
                        "effective_tool_name": resolved_effective_name,
                        "reason": result_text,
                    })
                } else if is_error {
                    json!({
                        "event_type": "Failed",
                        "tool_id": call_id,
                        "tool_name": tool_name,
                        "effective_tool_name": resolved_effective_name,
                        "error": result_text,
                        "duration_ms": duration_ms,
                    })
                } else {
                    json!({
                        "event_type": "Completed",
                        "tool_id": call_id,
                        "tool_name": tool_name,
                        "effective_tool_name": resolved_effective_name,
                        "result": structured_result.unwrap_or_else(|| json!({ "output": result_text })),
                        "result_for_assistant": result_text,
                        "duration_ms": duration_ms,
                    })
                };
                self.emit_raw(
                    "agentic://tool-event",
                    json!({
                        "sessionId": self.session_id,
                        "turnId": st.active_turn_id,
                        "roundId": st.active_round_id,
                        "toolEvent": tool_event,
                        "subagentParentInfo": self.subagent_parent_json(),
                    }),
                );
                if let Some(info) = bg_exec_completed {
                    if let Ok(payload) = serde_json::to_value(info) {
                        self.emit_raw("backend-event-backgroundcommandlifecycle", payload);
                    }
                }
            }
            KernelEvent::UsageUpdated {
                model_config_id,
                reported_total_tokens,
                cached_tokens_available,
                cache_write_tokens,
                is_subagent,
                input_tokens,
                cached_tokens,
                output_tokens,
                context_tokens,
                context_window,
                compression_threshold,
                ..
            } => {
                self.emit_raw(
                    "agentic://token-usage-updated",
                    json!({
                        "sessionId": self.session_id,
                        "turnId": st.active_turn_id,
                        "modelConfigId": model_config_id,
                        "effectiveModelName": st.model_name,
                        "inputTokens": input_tokens,
                        "outputTokens": output_tokens,
                        "totalTokens": reported_total_tokens.unwrap_or_else(|| input_tokens.saturating_add(output_tokens)),
                        "maxContextTokens": context_window,
                        "tokenDetails": { "compressionTriggerTokens": compression_threshold,
                            "estimatedContextTokens": (input_tokens == 0).then_some(context_tokens) },
                        "cachedTokens": cached_tokens_available.then_some(cached_tokens),
                        "cachedTokensAvailable": cached_tokens_available,
                        "cacheReportedInputTokens": cached_tokens_available.then_some(input_tokens),
                        "cacheWriteTokens": cache_write_tokens,
                        "isSubagent": st.active_is_subagent || is_subagent,
                    }),
                );
            }
            KernelEvent::SteeringInjected { steering_id, text } => {
                self.emit_raw(
                    "agentic://user-steering-injected",
                    json!({
                        "sessionId": self.session_id,
                        "turnId": st.active_turn_id,
                        "steeringId": steering_id,
                        "content": text,
                        "displayContent": text,
                    }),
                );
            }
            KernelEvent::CompactionStarted { compression_id, tokens_before, reason, context_window } => {
                st.active_compression_id = Some(compression_id.clone());
                self.emit_raw("agentic://context-compression-started", json!({
                    "sessionId": self.session_id, "turnId": st.active_turn_id, "compressionId": compression_id,
                    "trigger": reason, "tokensBefore": tokens_before, "contextWindow": context_window,
                }));
            }
            KernelEvent::CompactionProgress { stage } => {
                self.emit_raw("agentic://context-compression-progress", json!({
                    "sessionId": self.session_id, "turnId": st.active_turn_id, "compressionId": st.active_compression_id, "stage": stage,
                }));
            }
            KernelEvent::CompactionCompleted { tokens_before, tokens_after_est, summary, receipt, count } => {
                st.active_compression_id = None;
                self.emit_raw("agentic://context-compression-completed", json!({
                    "sessionId": self.session_id, "turnId": st.active_turn_id, "compressionId": receipt.id,
                    "compressionCount": count, "tokensBefore": tokens_before, "tokensAfter": tokens_after_est,
                    "compressionRatio": tokens_after_est as f64 / tokens_before.max(1) as f64,
                    "contextWindow": receipt.context_window, "durationMs": receipt.duration_ms,
                    "trigger": receipt.trigger, "hasSummary": true, "summarySource": receipt.summary_source,
                    "summaryContent": summary, "applied": true,
                }));
            }
            KernelEvent::CompactionFailed { error } => {
                self.emit_raw("agentic://context-compression-failed", json!({
                    "sessionId": self.session_id, "turnId": st.active_turn_id,
                    "compressionId": st.active_compression_id.take(), "error": error,
                }));
            }
            KernelEvent::BranchSwitched { new_leaf_id } => {
                self.emit_raw(
                    "flint-kernel://branch-switched",
                    json!({
                        "sessionId": self.session_id,
                        "leafId": new_leaf_id,
                    }),
                );
                self.emit_raw(
                    "agentic://session-history-changed",
                    json!({
                        "sessionId": self.session_id,
                        "settledTurnId": Value::Null,
                    }),
                );
            }
            KernelEvent::ModeSwitched {
                from_preset,
                to_preset,
            } => {
                self.emit_raw(
                    "flint-kernel://mode-switched",
                    json!({
                        "sessionId": self.session_id,
                        "fromPreset": from_preset,
                        "toPreset": to_preset,
                    }),
                );
            }
            KernelEvent::TurnCompleted {
                session_id: _,
                turn_id,
                status,
                summary,
            } => {
                let effective_sid = self.session_id.clone();
                if !st.active_round_id.is_empty() {
                    let round_duration_ms = st
                        .round_started_at
                        .map(|t| t.elapsed().as_millis() as u64);
                    self.emit_raw(
                        "agentic://model-round-completed",
                        json!({
                            "sessionId": effective_sid,
                            "turnId": turn_id,
                            "roundId": st.active_round_id,
                            "hasToolCalls": st.active_round_has_tools,
                            "effectiveModelName": st.model_name,
                            "durationMs": round_duration_ms,
                            "ttftMs": st.round_ttft_ms,
                            "subagentParentInfo": self.subagent_parent_json(),
                        }),
                    );
                    st.active_round_id.clear();
                }
                let turn_duration_ms = st
                    .turn_started_at
                    .take()
                    .map(|t| t.elapsed().as_millis() as u64);
                // Attribute the original user input so a 0-round first-packet
                // failure can be materialized with the real prompt instead of a
                // placeholder. Started turns use the `TurnStarted` snapshot;
                // never-started turns use the admission metadata bound to the
                // failing pending entry (unbound metadata only for child bridges
                // with no queued turns, so a queued later turn's input can never
                // leak onto this event).
                let failure_input = if turn_duration_ms.is_some() {
                    st.active_turn_input
                        .take()
                        .filter(|(id, _)| id == &turn_id)
                        .map(|(_, meta)| meta)
                } else {
                    st.active_turn_input = None;
                    let bound = st
                        .pending_turns
                        .iter_mut()
                        .find(|p| p.id.as_deref() == Some(&turn_id))
                        .and_then(|p| p.turn_input.take());
                    bound.or_else(|| {
                        st.pending_turns
                            .is_empty()
                            .then(|| st.pending_turn_meta.take())
                            .flatten()
                    })
                };
                if turn_duration_ms.is_none() {
                    st.pending_turns.retain(|p| p.id.as_deref() != Some(&turn_id));
                }
                let history = st.active_history.take().filter(|_| {
                    st.active_turn_id == turn_id
                });
                st.active_turn_id.clear();
                st.active_compression_id = None;
                st.deferred_tools.clear();
                let dangling_execs: Vec<ActiveExecCommand> = st
                    .active_exec_commands
                    .drain()
                    .map(|(_, entry)| entry)
                    .collect();
                // Drop lock before publishing terminal events so queue drain watchers
                // immediately observe `is_turn_active() == false` without contending on `state`.
                drop(st);
                if !dangling_execs.is_empty() {
                    let ended_at_sec = now_unix_secs();
                    for active in dangling_execs {
                        let info = BackgroundCommandLifecycleInfo {
                            agent_session_id: Some(effective_sid.clone()),
                            exec_session_id: active.exec_session_id,
                            command: active.command,
                            workdir: active.workdir,
                            remote: false,
                            tty: active.tty,
                            status: "cancelled".to_string(),
                            exit_code: None,
                            started_at: active.started_at_sec,
                            ended_at: Some(ended_at_sec),
                            timestamp: ended_at_sec,
                        };
                        if let Ok(payload) = serde_json::to_value(info) {
                            self.emit_raw("backend-event-backgroundcommandlifecycle", payload);
                        }
                    }
                }
                let outcome = crate::sessions::NativeTurnOutcome::from_kernel_status(&status)
                    .unwrap_or(crate::sessions::NativeTurnOutcome::Failed);
                let ended = now_unix_ms();
                let finish_reason = outcome.finish_reason();
                let mut payload = json!({
                    "sessionId": effective_sid, "turnId": turn_id,
                    "finishReason": finish_reason, "endTime": ended,
                    "subagentParentInfo": self.subagent_parent_json(),
                });
                let terminal_event = match outcome {
                    crate::sessions::NativeTurnOutcome::Cancelled => "agentic://dialog-turn-cancelled",
                    crate::sessions::NativeTurnOutcome::Failed => {
                        payload["error"] = json!(summary);
                        if let Some(meta) = &failure_input {
                            if !meta.user_input.trim().is_empty() {
                                payload["userInput"] = json!(meta.user_input);
                            }
                            if let Some(input) = &meta.original_user_input {
                                payload["originalUserInput"] = json!(input);
                            }
                            if let Some(metadata) = &meta.user_message_metadata {
                                payload["userMessageMetadata"] = metadata.clone();
                            }
                        }
                        "agentic://dialog-turn-failed"
                    }
                    _ => {
                        payload["success"] = json!(true);
                        payload["hasFinalResponse"] = json!(!summary.is_empty());
                        payload["durationMs"] = json!(turn_duration_ms);
                        if !summary.is_empty() { payload["finalText"] = json!(summary); }
                        "agentic://dialog-turn-completed"
                    }
                };
                let parent = self.subagent_parent_info.as_ref().map(|p| p.session_id.clone());
                let history = history.or_else(|| parent.as_ref().map(|_| (Default::default(), 0)));
                if let (Some((scope, index)), Some(store)) = (history, self.history_store.upgrade()) {
                    let mut sink = Self::with_publisher(&effective_sid, self.publisher.clone());
                    sink.journal = self.journal.clone();
                    // Settle before publishing; no foreground subscriber is needed.
                    let task = tokio::spawn(async move {
                        let settled = if let Some(parent) = parent {
                            let meta = failure_input.unwrap_or_default();
                            let started = ended.saturating_sub(turn_duration_ms.unwrap_or_default());
                            let rounds = if !summary.is_empty()
                                && !matches!(outcome, crate::sessions::NativeTurnOutcome::Failed | crate::sessions::NativeTurnOutcome::Cancelled)
                            {
                                json!([{"id":format!("{turn_id}-final"),"turnId":turn_id,
                                    "timestamp":started,"startTime":started,"endTime":ended,"status":"completed",
                                    "textItems":[{"id":format!("{turn_id}-text"),"content":summary,
                                        "timestamp":ended,"isMarkdown":true}]}])
                            } else { json!([]) };
                            let agent_type = meta.user_message_metadata.as_ref()
                                .and_then(|m| m.pointer("/sessionRelationship/subagentType"))
                                .and_then(Value::as_str).map(str::to_owned);
                            let doc = json!({"turnId":turn_id,"turnIndex":index,"sessionId":effective_sid,
                                "agentType":agent_type,"timestamp":started,"startTime":started,"endTime":ended,
                                "status":outcome.status(),"finishReason":finish_reason,"durationMs":turn_duration_ms,
                                "userMessage":{"id":format!("{turn_id}-user"),"content":meta.user_input,
                                    "timestamp":started,"metadata":meta.user_message_metadata},
                                "hasFinalResponse":rounds.as_array().is_some_and(|rows| !rows.is_empty()),
                                "modelRounds":rounds,"error":payload.get("error")});
                            match serde_json::from_value(doc) {
                                Ok(turn) => store.persist_child_terminal(scope, &parent, turn, outcome).await,
                                Err(err) => Err(err.to_string()),
                            }
                        } else {
                            store.settle_native_turn(scope, effective_sid.clone(), turn_id.clone(), index, outcome, ended).await
                        };
                        match settled {
                            Ok(time) => payload["endTime"] = json!(time),
                            Err(err) => log::warn!("Cannot persist settlement for {effective_sid}/{turn_id}: {err}"),
                        }
                        sink.emit_raw(terminal_event, payload);
                        sink.emit_idle_and_history(&turn_id);
                    });
                    *self.completion_task.lock().unwrap_or_else(|e| e.into_inner()) = Some(task);
                    return;
                }
                self.emit_raw(terminal_event, payload);
                self.emit_idle_and_history(&turn_id);
            }
            KernelEvent::CacheBreak {
                round,
                prev_cached_tokens,
                curr_cached_tokens,
                drop_tokens,
                reason,
            } => {
                eprintln!(
                    "[flint-daemon] flint-kernel CacheBreak session={} round={} prev={} curr={} drop={} reason={}",
                    self.session_id,
                    round,
                    prev_cached_tokens,
                    curr_cached_tokens,
                    drop_tokens,
                    reason
                );
            }
            KernelEvent::Retry {
                reason,
                status,
                wait_s,
                attempt,
                max_retries,
                layer,
            } => {
                if !st.active_turn_id.is_empty() && !st.active_round_id.is_empty() {
                    let attempt_id = format!("{}_a{}", st.active_round_id, attempt);
                    let category = match status {
                        Some(429) => "rate_limit".to_string(),
                        Some(code) => format!("http_{code}"),
                        None if !layer.trim().is_empty() => layer,
                        None => "retry".to_string(),
                    };
                    self.emit_raw(
                        "agentic://model-round-attempt-superseded",
                        json!({
                            "sessionId": self.session_id,
                            "turnId": st.active_turn_id,
                            "roundId": st.active_round_id,
                            "diagnostic": {
                                "attemptId": attempt_id,
                                "attemptIndex": attempt,
                                "category": category,
                                "rawError": reason,
                                "toolCalls": [],
                            },
                            "waitSeconds": wait_s,
                            "maxRetries": max_retries,
                            "subagentParentInfo": self.subagent_parent_json(),
                        }),
                    );
                }
            }
            KernelEvent::Log(_) => {}
        }
    }
}


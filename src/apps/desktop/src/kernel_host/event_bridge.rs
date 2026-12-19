//! 1:1 event bridge translating `flint_kernel::KernelEvent` into Desktop `agentic://*` Tauri events
//! consumed directly by the existing FlowChat UI without frontend rewrites.

use std::sync::{Arc, Mutex};
use std::time::Instant;

use flint_kernel::providers::StreamEvent;
use flint_kernel::{EventSinkPort, KernelEvent};
use serde_json::{json, Value};
use tauri::AppHandle;

pub type RawEventPublisher = Arc<dyn Fn(&str, Value) + Send + Sync>;

/// Per-turn metadata supplied by Desktop callers so `agentic://dialog-turn-started` matches the
/// legacy FlowChat contract (`userInput`, `workspacePath`, `workspaceId`, etc.).
#[derive(Debug, Clone, Default)]
pub struct TurnStartMetadata {
    pub user_input: String,
    pub original_user_input: Option<String>,
    pub user_message_metadata: Option<Value>,
    pub workspace_path: Option<String>,
    pub workspace_id: Option<String>,
    pub remote_connection_id: Option<String>,
}

#[derive(Default)]
struct StreamState {
    active_turn_id: String,
    active_round_id: String,
    active_round_has_tools: bool,
    model_name: String,
    turn_started_at: Option<Instant>,
    round_started_at: Option<Instant>,
    round_ttft_ms: Option<u64>,
    pending_turn_meta: Option<TurnStartMetadata>,
    /// Snapshot of the running turn's original input, set at `TurnStarted` and
    /// consumed by the `dialog-turn-failed` emitter.
    active_turn_input: Option<(String, TurnStartMetadata)>,
    active_compression_id: Option<String>,
}

/// Translates `flint-kernel` stream events into Desktop's `agentic://*` event contract.
pub struct DesktopEventBridge {
    session_id: String,
    publisher: RawEventPublisher,
    state: Mutex<StreamState>,
}

impl DesktopEventBridge {
    pub fn for_tauri(session_id: impl Into<String>, app_handle: AppHandle) -> Self {
        let publisher: RawEventPublisher = Arc::new(move |event_name, payload| {
            let _ = crate::host_events::emit_host_event_or_tauri(&app_handle, event_name, &payload);
        });
        Self::with_publisher(session_id, publisher)
    }

    pub fn with_publisher(session_id: impl Into<String>, publisher: RawEventPublisher) -> Self {
        Self {
            session_id: session_id.into(),
            publisher,
            state: Mutex::new(StreamState::default()),
        }
    }

    pub fn set_next_turn_metadata(&self, meta: TurnStartMetadata) {
        if let Ok(mut st) = self.state.lock() {
            st.pending_turn_meta = Some(meta);
        }
    }

    pub fn active_turn_id(&self) -> Option<String> {
        let st = self.state.lock().ok()?;
        let id = st.active_turn_id.trim();
        (!id.is_empty()).then(|| id.to_string())
    }

    fn emit_raw(&self, event_name: &str, payload: Value) {
        (self.publisher)(event_name, payload);
    }
}

impl EventSinkPort for DesktopEventBridge {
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
                st.active_turn_id = turn_id.clone();
                st.active_round_id.clear();
                st.active_round_has_tools = false;
                st.turn_started_at = Some(Instant::now());
                st.round_started_at = None;
                st.round_ttft_ms = None;
                let meta = if manual_compaction {
                    TurnStartMetadata {
                        user_input: "/compact".to_string(),
                        user_message_metadata: Some(json!({ "kind": "manual_compaction" })),
                        ..Default::default()
                    }
                } else { st.pending_turn_meta.take().unwrap_or_default() };
                st.active_turn_input = Some((turn_id.clone(), meta.clone()));
                self.emit_raw(
                    "agentic://dialog-turn-started",
                    json!({
                        "sessionId": self.session_id,
                        "turnId": turn_id,
                        "turnIndex": turn_index.saturating_sub(1),
                        "userInput": meta.user_input,
                        "originalUserInput": meta.original_user_input,
                        "userMessageMetadata": meta.user_message_metadata,
                        "workspacePath": meta.workspace_path,
                        "workspaceId": meta.workspace_id,
                        "remoteConnectionId": meta.remote_connection_id,
                        "subagentParentInfo": null,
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
                            "subagentParentInfo": null,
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
                        "subagentParentInfo": null,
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
                            "subagentParentInfo": null,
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
                            "subagentParentInfo": null,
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
                            "subagentParentInfo": null,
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
                            "params": input,
                        },
                        "subagentParentInfo": null,
                    }),
                );
            }
            KernelEvent::ToolProgress {
                call_id,
                tool_name,
                message,
                percentage,
            } => {
                self.emit_raw(
                    "agentic://tool-event",
                    json!({
                        "sessionId": self.session_id,
                        "turnId": st.active_turn_id,
                        "roundId": st.active_round_id,
                        "toolEvent": {
                            "event_type": "Progress",
                            "tool_id": call_id,
                            "tool_name": tool_name,
                            "message": message,
                            "percentage": percentage.unwrap_or(0.0),
                        },
                        "subagentParentInfo": null,
                    }),
                );
            }
            KernelEvent::ToolStreamChunk {
                call_id,
                tool_name,
                data,
            } => {
                self.emit_raw(
                    "agentic://tool-event",
                    json!({
                        "sessionId": self.session_id,
                        "turnId": st.active_turn_id,
                        "roundId": st.active_round_id,
                        "toolEvent": {
                            "event_type": "StreamChunk",
                            "tool_id": call_id,
                            "tool_name": tool_name,
                            "data": data,
                        },
                        "subagentParentInfo": null,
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
                let tool_event = if blocked {
                    json!({
                        "event_type": "Rejected",
                        "tool_id": call_id,
                        "tool_name": tool_name,
                        "effective_tool_name": effective_tool_name,
                    })
                } else if is_error {
                    json!({
                        "event_type": "Failed",
                        "tool_id": call_id,
                        "tool_name": tool_name,
                        "effective_tool_name": effective_tool_name,
                        "error": result_text,
                    })
                } else {
                    json!({
                        "event_type": "Completed",
                        "tool_id": call_id,
                        "tool_name": tool_name,
                        "effective_tool_name": effective_tool_name,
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
                        "subagentParentInfo": null,
                    }),
                );
            }
            KernelEvent::UsageUpdated {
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
                        "effectiveModelName": st.model_name,
                        "inputTokens": input_tokens,
                        "outputTokens": output_tokens,
                        "totalTokens": input_tokens.saturating_add(output_tokens),
                        "maxContextTokens": context_window,
                        "tokenDetails": { "compressionTriggerTokens": compression_threshold,
                            "estimatedContextTokens": (input_tokens == 0).then_some(context_tokens) },
                        "cachedTokens": cached_tokens,
                        "isSubagent": false,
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
                session_id,
                turn_id,
                status,
                summary,
            } => {
                if !st.active_round_id.is_empty() {
                    let round_duration_ms = st
                        .round_started_at
                        .map(|t| t.elapsed().as_millis() as u64);
                    self.emit_raw(
                        "agentic://model-round-completed",
                        json!({
                            "sessionId": session_id,
                            "turnId": turn_id,
                            "roundId": st.active_round_id,
                            "hasToolCalls": st.active_round_has_tools,
                            "effectiveModelName": st.model_name,
                            "durationMs": round_duration_ms,
                            "ttftMs": st.round_ttft_ms,
                            "subagentParentInfo": null,
                        }),
                    );
                    st.active_round_id.clear();
                }
                let turn_duration_ms = st
                    .turn_started_at
                    .take()
                    .map(|t| t.elapsed().as_millis() as u64);
                match status.as_str() {
                    "cancelled" => {
                        self.emit_raw(
                            "agentic://dialog-turn-cancelled",
                            json!({ "sessionId": session_id, "turnId": turn_id }),
                        );
                    }
                    "error" | "aborted" | "context_full" => {
                        // Desktop turns run strictly serially on this bridge, so
                        // the snapshot (started turn) or the pending admission
                        // metadata (0-round first-packet failure) always belongs
                        // to the failing turn.
                        let failure_input = if turn_duration_ms.is_some() {
                            st.active_turn_input
                                .take()
                                .filter(|(id, _)| id == &turn_id)
                                .map(|(_, meta)| meta)
                        } else {
                            st.active_turn_input = None;
                            st.pending_turn_meta.take()
                        };
                        let mut payload = json!({
                            "sessionId": session_id,
                            "turnId": turn_id,
                            "error": summary,
                        });
                        if let Some(meta) = failure_input {
                            if !meta.user_input.trim().is_empty() {
                                payload["userInput"] = json!(meta.user_input);
                            }
                            if meta
                                .original_user_input
                                .as_deref()
                                .is_some_and(|s| !s.trim().is_empty())
                            {
                                payload["originalUserInput"] = json!(meta.original_user_input);
                            }
                            if let Some(metadata) = meta.user_message_metadata {
                                payload["userMessageMetadata"] = metadata;
                            }
                        }
                        self.emit_raw("agentic://dialog-turn-failed", payload);
                    }
                    _ => {
                        self.emit_raw(
                            "agentic://dialog-turn-completed",
                            json!({
                                "sessionId": session_id,
                                "turnId": turn_id,
                                "success": true,
                                "finishReason": status,
                                "hasFinalResponse": !summary.is_empty(),
                                "durationMs": turn_duration_ms,
                            }),
                        );
                    }
                }
            }
            KernelEvent::CacheBreak {
                round,
                prev_cached_tokens,
                curr_cached_tokens,
                drop_tokens,
                reason,
            } => {
                log::warn!(
                    "flint-kernel CacheBreak session={} round={} prev={} curr={} drop={} reason={}",
                    self.session_id,
                    round,
                    prev_cached_tokens,
                    curr_cached_tokens,
                    drop_tokens,
                    reason
                );
            }
            KernelEvent::Retry { .. } | KernelEvent::Log(_) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bridges_kernel_lifecycle_into_agentic_event_sequence() {
        let log = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        let log_c = Arc::clone(&log);
        let bridge = DesktopEventBridge::with_publisher(
            "sess_1",
            Arc::new(move |name, val| {
                log_c.lock().unwrap().push((name.to_string(), val));
            }),
        );

        bridge.emit(KernelEvent::TurnStarted {
            manual_compaction: false,
            session_id: "sess_1".into(),
            turn_id: "t1".into(),
            turn_index: 1,
        });
        bridge.emit(KernelEvent::ModelRoundStarted {
            turn_id: "t1".into(),
            round_index: 1,
            model: "deepseek-v4".into(),
            provider: flint_kernel::ProviderKind::OpenAiChat,
        });
        bridge.emit(KernelEvent::Stream(StreamEvent::TextDelta("hello".into())));
        bridge.emit(KernelEvent::ToolStarted {
            call_id: "c1".into(),
            tool_name: "Read".into(),
            effective_tool_name: None,
            input: json!({ "path": "Cargo.toml" }),
            description: "Read Cargo.toml".into(),
        });
        bridge.emit(KernelEvent::ToolCompleted {
            call_id: "c1".into(),
            tool_name: "Read".into(),
            effective_tool_name: None,
            duration_ms: 12,
            result_text: "ok".into(),
            structured_result: None,
            output_path: None,
            blocked: false,
            is_error: false,
        });
        bridge.emit(KernelEvent::TurnCompleted {
            session_id: "sess_1".into(),
            turn_id: "t1".into(),
            status: "completed".into(),
            summary: "hello".into(),
        });

        let events = log.lock().unwrap();
        let names: Vec<&str> = events.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "agentic://dialog-turn-started",
                "agentic://model-round-started",
                "agentic://text-chunk",
                "agentic://tool-event",
                "agentic://tool-event",
                "agentic://model-round-completed",
                "agentic://dialog-turn-completed",
            ]
        );
    }

    fn failed_payloads<'a>(
        events: &'a [(String, Value)],
    ) -> impl Iterator<Item = &'a Value> {
        events
            .iter()
            .filter(|(name, _)| name == "agentic://dialog-turn-failed")
            .map(|(_, payload)| payload)
    }

    #[test]
    fn failed_turn_payload_carries_admission_user_input_on_first_packet_failure() {
        let log = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        let log_c = Arc::clone(&log);
        let bridge = DesktopEventBridge::with_publisher(
            "sess_failed_1",
            Arc::new(move |name, val| {
                log_c.lock().unwrap().push((name.to_string(), val));
            }),
        );
        bridge.set_next_turn_metadata(TurnStartMetadata {
            user_input: "帮我查一下天气".into(),
            user_message_metadata: Some(json!({ "kind": "btw" })),
            ..Default::default()
        });

        // First-packet failure: the kernel settles the turn without TurnStarted.
        bridge.emit(KernelEvent::TurnCompleted {
            session_id: "sess_failed_1".into(),
            turn_id: "t0".into(),
            status: "error".into(),
            summary: "tls handshake eof".into(),
        });

        let events = log.lock().unwrap();
        let payload = failed_payloads(&events).next().expect("failed event");
        assert_eq!(payload["userInput"], "帮我查一下天气");
        assert_eq!(payload["userMessageMetadata"]["kind"], "btw");
        assert!(payload.get("originalUserInput").is_none());
    }

    #[test]
    fn failed_turn_payload_carries_snapshotted_user_input_after_turn_started() {
        let log = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        let log_c = Arc::clone(&log);
        let bridge = DesktopEventBridge::with_publisher(
            "sess_failed_2",
            Arc::new(move |name, val| {
                log_c.lock().unwrap().push((name.to_string(), val));
            }),
        );
        bridge.set_next_turn_metadata(TurnStartMetadata {
            user_input: "second prompt".into(),
            original_user_input: Some(" second prompt ".into()),
            ..Default::default()
        });
        bridge.emit(KernelEvent::TurnStarted {
            manual_compaction: false,
            session_id: "sess_failed_2".into(),
            turn_id: "t1".into(),
            turn_index: 1,
        });
        bridge.emit(KernelEvent::TurnCompleted {
            session_id: "sess_failed_2".into(),
            turn_id: "t1".into(),
            status: "error".into(),
            summary: "boom".into(),
        });

        let events = log.lock().unwrap();
        let payload = failed_payloads(&events).next().expect("failed event");
        assert_eq!(payload["userInput"], "second prompt");
        assert_eq!(payload["originalUserInput"], " second prompt ");
    }

    #[test]
    fn successful_turn_payload_stays_free_of_user_input_fields() {
        let log = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        let log_c = Arc::clone(&log);
        let bridge = DesktopEventBridge::with_publisher(
            "sess_ok",
            Arc::new(move |name, val| {
                log_c.lock().unwrap().push((name.to_string(), val));
            }),
        );
        bridge.set_next_turn_metadata(TurnStartMetadata {
            user_input: "hello".into(),
            ..Default::default()
        });
        bridge.emit(KernelEvent::TurnStarted {
            manual_compaction: false,
            session_id: "sess_ok".into(),
            turn_id: "t1".into(),
            turn_index: 1,
        });
        bridge.emit(KernelEvent::TurnCompleted {
            session_id: "sess_ok".into(),
            turn_id: "t1".into(),
            status: "completed".into(),
            summary: "ok".into(),
        });

        let events = log.lock().unwrap();
        let completed = events
            .iter()
            .find(|(name, _)| name == "agentic://dialog-turn-completed")
            .map(|(_, payload)| payload)
            .expect("completed event");
        assert!(completed.get("userInput").is_none());
    }
}

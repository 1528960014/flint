//! Sequenced event ring buffer, live interactive approval cache, and
//! `DaemonEventBus` -> `mobile/v1` 5-event normalizer.

use std::collections::{HashMap, VecDeque};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    RwLock,
};

use flint_mobile_protocol::{
    now_unix_secs, ApprovalDecision, MobileApprovalChangedEvent, MobileApprovalItem,
    MobileChatDeltaEvent, MobileChatTurnStateEvent, MobileCockpitUpdatedEvent, MobileEventEnvelope,
    MobileEventKind, MobileEventsSyncResult, MobileHostHeartbeatEvent,
};
use serde_json::Value;
use tokio::sync::broadcast;

use crate::HostEventEnvelope;

/// Maximum number of recent `MobileEventEnvelope` items kept in memory for cursor replay.
pub const EVENT_RING_CAPACITY: usize = 2048;

/// Origin of an interactive approval captured from `DaemonEventBus`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LiveApprovalKind {
    AcpPermission {
        allow_once_option_id: Option<String>,
        allow_session_option_id: Option<String>,
        deny_option_id: Option<String>,
    },
    ToolConfirmation,
    KernelPermission,
}

#[derive(Debug, Clone)]
pub(crate) struct LiveApprovalEntry {
    pub kind: LiveApprovalKind,
    pub item: MobileApprovalItem,
}

/// Broadcast notification wrapping a sequenced `MobileEventEnvelope` with optional
/// routing scope so `mobile.chat.delta` only goes to subscribed clients.
#[derive(Debug, Clone)]
pub(crate) struct SequencedMobileEvent {
    pub envelope: MobileEventEnvelope,
    pub session_id: Option<String>,
    pub assistant_id: Option<String>,
}

const MAX_LIVE_APPROVALS: usize = 256;

/// In-memory sequenced ring buffer + live approval tracker.
pub(crate) struct MobileEventHub {
    epoch: i64,
    seq: AtomicU64,
    ring: RwLock<VecDeque<MobileEventEnvelope>>,
    live_approvals: RwLock<HashMap<String, LiveApprovalEntry>>,
    resolved_approvals: RwLock<VecDeque<MobileApprovalItem>>,
    tx: broadcast::Sender<SequencedMobileEvent>,
}

impl MobileEventHub {
    pub(crate) fn new() -> Self {
        let (tx, _) = broadcast::channel(512);
        Self {
            epoch: now_unix_secs(),
            seq: AtomicU64::new(0),
            ring: RwLock::new(VecDeque::with_capacity(EVENT_RING_CAPACITY)),
            live_approvals: RwLock::new(HashMap::new()),
            resolved_approvals: RwLock::new(VecDeque::with_capacity(64)),
            tx,
        }
    }

    pub(crate) fn epoch(&self) -> i64 {
        self.epoch
    }

    pub(crate) fn latest_seq(&self) -> u64 {
        self.seq.load(Ordering::Acquire)
    }

    pub(crate) fn subscribe(&self) -> broadcast::Receiver<SequencedMobileEvent> {
        self.tx.subscribe()
    }

    /// Push a normalized `mobile.event` into the ring buffer and broadcast to active clients.
    pub(crate) fn push_event<P: serde::Serialize>(
        &self,
        kind: MobileEventKind,
        payload: &P,
        session_id: Option<String>,
        assistant_id: Option<String>,
    ) -> Option<MobileEventEnvelope> {
        let seq = self.seq.fetch_add(1, Ordering::AcqRel) + 1;
        let envelope = MobileEventEnvelope::new(seq, self.epoch, kind, payload).ok()?;
        {
            let mut ring = self.ring.write().unwrap_or_else(|p| p.into_inner());
            if ring.len() >= EVENT_RING_CAPACITY {
                ring.pop_front();
            }
            ring.push_back(envelope.clone());
        }
        let _ = self.tx.send(SequencedMobileEvent {
            envelope: envelope.clone(),
            session_id,
            assistant_id,
        });
        Some(envelope)
    }

    /// Emit a `mobile.host.heartbeat` event.
    pub(crate) fn emit_heartbeat(&self, host_id: &str) {
        let next_seq = self.latest_seq() + 1;
        let payload = MobileHostHeartbeatEvent {
            host_id: host_id.to_string(),
            epoch: self.epoch,
            latest_seq: next_seq,
            ts: now_unix_secs(),
        };
        let _ = self.push_event(MobileEventKind::HostHeartbeat, &payload, None, None);
    }

    /// Replay events strictly after `after_seq` for `mobile.events.sync`.
    pub(crate) fn sync(
        &self,
        after_seq: u64,
        client_epoch: i64,
        limit: Option<u32>,
    ) -> MobileEventsSyncResult {
        let latest_seq = self.latest_seq();
        let max_items = limit.unwrap_or(200).clamp(1, 1000) as usize;
        let ring = self.ring.read().unwrap_or_else(|p| p.into_inner());

        let epoch_mismatch = client_epoch != 0 && client_epoch != self.epoch;
        let oldest_seq = ring.front().map(|e| e.seq).unwrap_or(latest_seq + 1);
        let cursor_evicted = !epoch_mismatch
            && after_seq > 0
            && !ring.is_empty()
            && after_seq.saturating_add(1) < oldest_seq;

        let mut events: Vec<MobileEventEnvelope> = if epoch_mismatch {
            ring.iter().cloned().collect()
        } else {
            ring.iter().filter(|e| e.seq > after_seq).cloned().collect()
        };

        let over_limit = events.len() > max_items;
        if over_limit {
            events.truncate(max_items);
        }

        MobileEventsSyncResult {
            epoch: self.epoch,
            latest_seq,
            truncated: epoch_mismatch || cursor_evicted || over_limit,
            events,
        }
    }

    /// List currently pending interactive approvals observed from `DaemonEventBus`.
    pub(crate) fn pending_live_approvals(&self) -> Vec<MobileApprovalItem> {
        let mut items: Vec<MobileApprovalItem> = self
            .live_approvals
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .values()
            .map(|entry| entry.item.clone())
            .collect();
        items.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        items
    }

    pub(crate) fn recent_resolved_approvals(&self) -> Vec<MobileApprovalItem> {
        self.resolved_approvals
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .cloned()
            .collect()
    }

    pub(crate) fn lookup_live_approval(&self, approval_id: &str) -> Option<LiveApprovalEntry> {
        self.live_approvals
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .get(approval_id)
            .cloned()
    }

    pub(crate) fn mark_live_approval_resolved(
        &self,
        approval_id: &str,
        decision: ApprovalDecision,
        note: Option<String>,
    ) -> Option<MobileApprovalItem> {
        let removed = self
            .live_approvals
            .write()
            .unwrap_or_else(|p| p.into_inner())
            .remove(approval_id);
        let mut item = removed?.item;
        item.status = match decision {
            ApprovalDecision::Deny => "rejected".to_string(),
            ApprovalDecision::AllowOnce | ApprovalDecision::AllowSession => "approved".to_string(),
        };
        item.decision = Some(decision);
        item.note = note;
        item.resolved_at = Some(now_unix_secs());

        {
            let mut resolved = self
                .resolved_approvals
                .write()
                .unwrap_or_else(|p| p.into_inner());
            if resolved.len() >= 64 {
                resolved.pop_front();
            }
            resolved.push_back(item.clone());
        }

        let pending_count = self
            .live_approvals
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .len() as u32;
        let _ = self.push_event(
            MobileEventKind::ApprovalChanged,
            &MobileApprovalChangedEvent {
                action: "resolved".to_string(),
                approval: item.clone(),
                pending_count,
            },
            item.session_id.clone(),
            item.assistant_id.clone(),
        );
        Some(item)
    }

    /// Ingest a raw `HostEventEnvelope` from `DaemonEventBus` and emit normalized `mobile.event`(s).
    pub(crate) fn ingest_daemon_event(&self, env: &HostEventEnvelope) {
        let name = env.event.as_str();
        let p = &env.payload;

        match name {
            "agentic://text-chunk" => {
                let delta = str_field(p, &["text", "delta", "chunk", "content"])
                    .unwrap_or("")
                    .to_string();
                if delta.is_empty() {
                    return;
                }
                let session_id = str_field(p, &["sessionId", "session_id"])
                    .unwrap_or("")
                    .to_string();
                let turn_id = str_field(p, &["turnId", "turn_id", "dialogTurnId"])
                    .unwrap_or("")
                    .to_string();
                let assistant_id = str_field(p, &["assistantId", "assistant_id", "workspaceId"])
                    .unwrap_or("")
                    .to_string();
                let channel = str_field(p, &["channel", "kind", "streamType"]).map(str::to_string);
                let payload = MobileChatDeltaEvent {
                    assistant_id: assistant_id.clone(),
                    session_id: session_id.clone(),
                    turn_id,
                    delta,
                    channel,
                };
                let _ = self.push_event(
                    MobileEventKind::ChatDelta,
                    &payload,
                    (!session_id.is_empty()).then_some(session_id),
                    (!assistant_id.is_empty()).then_some(assistant_id),
                );
            }
            "agentic://dialog-turn-started"
            | "agentic://dialog-turn-completed"
            | "agentic://dialog-turn-failed"
            | "agentic://dialog-turn-cancelled" => {
                let state = match name {
                    "agentic://dialog-turn-started" => "running",
                    "agentic://dialog-turn-completed" => "completed",
                    "agentic://dialog-turn-failed" => "failed",
                    _ => "cancelled",
                };
                let session_id = str_field(p, &["sessionId", "session_id"])
                    .unwrap_or("")
                    .to_string();
                let turn_id = str_field(p, &["turnId", "turn_id", "dialogTurnId"])
                    .unwrap_or("")
                    .to_string();
                let assistant_id = str_field(p, &["assistantId", "assistant_id", "workspaceId"])
                    .unwrap_or("")
                    .to_string();
                let error = str_field(p, &["error", "message", "reason"]).map(str::to_string);
                let payload = MobileChatTurnStateEvent {
                    assistant_id: assistant_id.clone(),
                    session_id: session_id.clone(),
                    turn_id,
                    state: state.to_string(),
                    error,
                };
                let _ = self.push_event(
                    MobileEventKind::ChatTurnState,
                    &payload,
                    (!session_id.is_empty()).then_some(session_id),
                    (!assistant_id.is_empty()).then_some(assistant_id),
                );
            }
            "backend-event-acppermissionrequest" => {
                self.ingest_acp_permission_request(p);
            }
            "agentic://acp-permission-resolved" => {
                if let Some(id) =
                    str_field(p, &["permissionId", "permission_id", "requestId", "id"])
                {
                    let approved = p
                        .get("approve")
                        .or_else(|| p.get("approved"))
                        .and_then(Value::as_bool)
                        .unwrap_or(true);
                    let decision = if approved {
                        ApprovalDecision::AllowOnce
                    } else {
                        ApprovalDecision::Deny
                    };
                    let _ = self.mark_live_approval_resolved(id, decision, None);
                }
            }
            "backend-event-toolcallconfirmation" => {
                self.ingest_tool_confirmation(p, LiveApprovalKind::ToolConfirmation);
            }
            "permission://event" => {
                let event_type =
                    str_field(p, &["type", "kind", "eventType", "action"]).unwrap_or("");
                if matches!(event_type, "resolved" | "cancelled" | "expired") {
                    if let Some(id) = str_field(
                        p,
                        &[
                            "callId",
                            "call_id",
                            "requestId",
                            "request_id",
                            "toolCallId",
                            "id",
                        ],
                    ) {
                        let allowed = p
                            .get("allowed")
                            .or_else(|| p.get("allow"))
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let decision = if allowed {
                            ApprovalDecision::AllowOnce
                        } else {
                            ApprovalDecision::Deny
                        };
                        let _ = self.mark_live_approval_resolved(id, decision, None);
                    }
                } else {
                    self.ingest_tool_confirmation(p, LiveApprovalKind::KernelPermission);
                }
            }
            "flint://super-agent-updated" => {
                // Emit both cockpit.updated and approval.changed if approvals are mentioned.
                let now = now_unix_secs();
                let _ = self.push_event(
                    MobileEventKind::CockpitUpdated,
                    &MobileCockpitUpdatedEvent {
                        reason: Some("super_agent_updated".to_string()),
                        active_missions: None,
                        running_jobs: None,
                        pending_approvals: None,
                        alerts_count: None,
                        updated_at: now,
                    },
                    None,
                    None,
                );
                if p.get("approvalId").is_some()
                    || p.get("results").is_some()
                    || p.get("pendingApprovals").is_some()
                {
                    let approval = MobileApprovalItem {
                        approval_id: str_field(p, &["approvalId", "id"])
                            .unwrap_or("super_agent")
                            .to_string(),
                        assistant_id: str_field(p, &["leadAssistantId", "assistantId"])
                            .map(str::to_string),
                        session_id: str_field(p, &["sessionId"]).map(str::to_string),
                        kind: "super_agent".to_string(),
                        title: str_field(p, &["title"])
                            .unwrap_or("Super-Agent approval updated")
                            .to_string(),
                        description: str_field(p, &["summary", "message"]).map(str::to_string),
                        status: str_field(p, &["status"]).unwrap_or("updated").to_string(),
                        tool_name: None,
                        risk_level: None,
                        created_at: now,
                        resolved_at: None,
                        decision: None,
                        note: None,
                    };
                    let pending_count = self
                        .live_approvals
                        .read()
                        .unwrap_or_else(|p| p.into_inner())
                        .len() as u32;
                    let _ = self.push_event(
                        MobileEventKind::ApprovalChanged,
                        &MobileApprovalChangedEvent {
                            action: "updated".to_string(),
                            approval,
                            pending_count,
                        },
                        None,
                        None,
                    );
                }
            }
            "flint://chief-alert" | "flint://bg-job-updated" | "flint://worker-updated" => {
                let reason = match name {
                    "flint://chief-alert" => "chief_alert",
                    "flint://bg-job-updated" => "bg_job_updated",
                    _ => "worker_updated",
                };
                let _ = self.push_event(
                    MobileEventKind::CockpitUpdated,
                    &MobileCockpitUpdatedEvent {
                        reason: Some(reason.to_string()),
                        active_missions: None,
                        running_jobs: None,
                        pending_approvals: None,
                        alerts_count: None,
                        updated_at: now_unix_secs(),
                    },
                    None,
                    None,
                );
            }
            _ => {}
        }
    }

    fn ingest_acp_permission_request(&self, p: &Value) {
        let Some(id) = str_field(
            p,
            &[
                "permissionId",
                "permission_id",
                "requestId",
                "request_id",
                "id",
            ],
        )
        .filter(|s| !s.is_empty()) else {
            return;
        };

        let mut allow_once = None;
        let mut allow_session = None;
        let mut deny = None;
        if let Some(options) = p.get("options").and_then(Value::as_array) {
            for opt in options {
                let opt_id = str_field(opt, &["optionId", "option_id", "id"]);
                let kind = str_field(opt, &["kind", "type", "name"])
                    .unwrap_or("")
                    .to_lowercase();
                if let Some(oid) = opt_id {
                    if kind.contains("always") || kind.contains("session") {
                        allow_session.get_or_insert_with(|| oid.to_string());
                    } else if kind.contains("allow") || kind.contains("once") {
                        allow_once.get_or_insert_with(|| oid.to_string());
                    } else if kind.contains("reject") || kind.contains("deny") {
                        deny.get_or_insert_with(|| oid.to_string());
                    }
                }
            }
        }

        let tool_name = str_field(p, &["toolName", "tool_name", "toolTitle"])
            .or_else(|| {
                p.get("toolCall")
                    .and_then(|tc| str_field(tc, &["title", "name", "kind"]))
            })
            .map(str::to_string);
        let title = str_field(p, &["title", "summary"])
            .map(str::to_string)
            .or_else(|| tool_name.clone())
            .unwrap_or_else(|| format!("ACP permission request ({id})"));

        let item = MobileApprovalItem {
            approval_id: id.to_string(),
            assistant_id: str_field(p, &["assistantId", "assistant_id", "workspaceId"])
                .map(str::to_string),
            session_id: str_field(p, &["sessionId", "session_id"]).map(str::to_string),
            kind: "acp_permission".to_string(),
            title,
            description: str_field(p, &["description", "command", "detail"]).map(str::to_string),
            status: "pending".to_string(),
            tool_name,
            risk_level: str_field(p, &["riskLevel", "risk_level"]).map(str::to_string),
            created_at: now_unix_secs(),
            resolved_at: None,
            decision: None,
            note: None,
        };

        let pending_count = {
            let mut map = self
                .live_approvals
                .write()
                .unwrap_or_else(|p| p.into_inner());
            if !map.contains_key(id) && map.len() >= MAX_LIVE_APPROVALS {
                if let Some(oldest_key) = map
                    .iter()
                    .min_by_key(|(_, entry)| entry.item.created_at)
                    .map(|(k, _)| k.clone())
                {
                    map.remove(&oldest_key);
                }
            }
            map.insert(
                id.to_string(),
                LiveApprovalEntry {
                    kind: LiveApprovalKind::AcpPermission {
                        allow_once_option_id: allow_once,
                        allow_session_option_id: allow_session,
                        deny_option_id: deny,
                    },
                    item: item.clone(),
                },
            );
            map.len() as u32
        };

        let _ = self.push_event(
            MobileEventKind::ApprovalChanged,
            &MobileApprovalChangedEvent {
                action: "created".to_string(),
                approval: item.clone(),
                pending_count,
            },
            item.session_id,
            item.assistant_id,
        );
    }

    fn ingest_tool_confirmation(&self, p: &Value, kind: LiveApprovalKind) {
        let Some(id) = str_field(
            p,
            &[
                "toolCallId",
                "tool_call_id",
                "callId",
                "call_id",
                "requestId",
                "request_id",
                "toolId",
                "tool_id",
                "id",
            ],
        )
        .filter(|s| !s.is_empty()) else {
            return;
        };

        let tool_name =
            str_field(p, &["toolName", "tool_name", "name", "tool"]).map(str::to_string);
        let title = str_field(p, &["title", "summary"])
            .map(str::to_string)
            .or_else(|| tool_name.as_ref().map(|t| format!("Confirm tool: {t}")))
            .unwrap_or_else(|| format!("Tool confirmation ({id})"));

        let item = MobileApprovalItem {
            approval_id: id.to_string(),
            assistant_id: str_field(p, &["assistantId", "assistant_id", "workspaceId"])
                .map(str::to_string),
            session_id: str_field(p, &["sessionId", "session_id"]).map(str::to_string),
            kind: match kind {
                LiveApprovalKind::KernelPermission => "kernel_permission".to_string(),
                _ => "tool_confirmation".to_string(),
            },
            title,
            description: str_field(p, &["description", "message", "command", "reason"])
                .map(str::to_string),
            status: "pending".to_string(),
            tool_name,
            risk_level: str_field(p, &["riskLevel", "risk_level"]).map(str::to_string),
            created_at: now_unix_secs(),
            resolved_at: None,
            decision: None,
            note: None,
        };

        let pending_count = {
            let mut map = self
                .live_approvals
                .write()
                .unwrap_or_else(|p| p.into_inner());
            if !map.contains_key(id) && map.len() >= MAX_LIVE_APPROVALS {
                if let Some(oldest_key) = map
                    .iter()
                    .min_by_key(|(_, entry)| entry.item.created_at)
                    .map(|(k, _)| k.clone())
                {
                    map.remove(&oldest_key);
                }
            }
            map.insert(
                id.to_string(),
                LiveApprovalEntry {
                    kind,
                    item: item.clone(),
                },
            );
            map.len() as u32
        };

        let _ = self.push_event(
            MobileEventKind::ApprovalChanged,
            &MobileApprovalChangedEvent {
                action: "created".to_string(),
                approval: item.clone(),
                pending_count,
            },
            item.session_id,
            item.assistant_id,
        );
    }
}

pub(crate) fn str_field<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(s) = value.get(*key).and_then(Value::as_str) {
            return Some(s);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn live_approvals_evicts_oldest_when_reaching_cap() {
        let hub = MobileEventHub::new();
        for idx in 0..(MAX_LIVE_APPROVALS + 20) {
            let env = HostEventEnvelope {
                event: "backend-event-toolcallconfirmation".to_string(),
                payload: json!({
                    "toolCallId": format!("call-{idx}"),
                    "toolName": "Bash",
                    "sessionId": "sess-1"
                }),
            };
            hub.ingest_daemon_event(&env);
        }
        let pending = hub.pending_live_approvals();
        assert_eq!(pending.len(), MAX_LIVE_APPROVALS);
    }
}

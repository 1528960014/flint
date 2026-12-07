//! Desktop implementations of `PermissionPort` and `CheckpointPort` for `flint-kernel`.

use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use dashmap::DashMap;
use flint_kernel::shell::{classify_command_safety, CommandSafety};
use flint_kernel::{
    ApprovalDecision, BashPermissionPolicy, CheckpointBoundary, CheckpointPort, PermissionIntent,
    PermissionPort, PermissionRequest,
};
use openbitfun_core::flint_checkpoint::{
    CreateCheckpointRequest, TurnCheckpointBoundary, TurnCheckpointService,
};
use openbitfun_product_domains::tool_permissions::PermissionMode;
use serde_json::json;
use tokio::sync::oneshot;

use crate::kernel_host::event_bridge::RawEventPublisher;

/// Shared registry of in-flight interactive permission prompts and live
/// per-session / per-turn permission mode overrides for `flint-kernel`.
#[derive(Default, Clone)]
pub struct KernelPermissionBroker {
    pending: Arc<DashMap<String, (oneshot::Sender<ApprovalDecision>, RawEventPublisher)>>,
    session_modes: Arc<DashMap<String, PermissionMode>>,
    active_turn_modes: Arc<DashMap<String, (String, PermissionMode)>>,
}

impl KernelPermissionBroker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_session_mode(&self, session_id: &str, mode: Option<PermissionMode>) {
        match mode {
            Some(mode) => {
                self.session_modes.insert(session_id.to_string(), mode);
            }
            None => {
                self.session_modes.remove(session_id);
            }
        }
    }

    pub fn session_mode(&self, session_id: &str) -> Option<PermissionMode> {
        self.session_modes.get(session_id).map(|entry| *entry.value())
    }

    pub fn set_active_turn_mode(
        &self,
        session_id: &str,
        turn_id: &str,
        mode: Option<PermissionMode>,
    ) {
        match mode {
            Some(mode) => {
                self.active_turn_modes
                    .insert(session_id.to_string(), (turn_id.to_string(), mode));
            }
            None => {
                self.clear_active_turn_mode(session_id, Some(turn_id));
            }
        }
    }

    pub fn clear_active_turn_mode(&self, session_id: &str, expected_turn_id: Option<&str>) {
        match expected_turn_id {
            Some(turn_id) => {
                let matches = self
                    .active_turn_modes
                    .get(session_id)
                    .is_some_and(|entry| entry.value().0 == turn_id);
                if matches {
                    self.active_turn_modes.remove(session_id);
                }
            }
            None => {
                self.active_turn_modes.remove(session_id);
            }
        }
    }

    pub fn active_turn_mode(&self, session_id: &str, turn_id: &str) -> Option<PermissionMode> {
        self.active_turn_modes
            .get(session_id)
            .filter(|entry| entry.value().0 == turn_id)
            .map(|entry| entry.value().1)
    }

    pub fn effective_policy(
        &self,
        session_id: &str,
        fallback: BashPermissionPolicy,
    ) -> BashPermissionPolicy {
        let mode = self
            .active_turn_modes
            .get(session_id)
            .map(|entry| entry.value().1)
            .or_else(|| self.session_modes.get(session_id).map(|entry| *entry.value()));
        match mode {
            Some(PermissionMode::FullAccess) => BashPermissionPolicy::AutoApprove,
            Some(PermissionMode::AutoApprove) => BashPermissionPolicy::Smart,
            Some(PermissionMode::Ask) => BashPermissionPolicy::AlwaysAsk,
            None => fallback,
        }
    }

    pub fn resolve(&self, call_id: &str, allow: bool, reason: Option<String>) -> bool {
        let Some((_, (tx, publisher))) = self.pending.remove(call_id) else {
            return false;
        };
        let decision = if allow {
            ApprovalDecision::Allow
        } else {
            ApprovalDecision::Deny(reason.unwrap_or_else(|| "denied by user".to_string()))
        };
        (publisher)(
            "permission://event",
            json!({
                "event": "replied",
                "requestId": call_id,
                "reply": if allow { "once" } else { "reject" },
                "source": "flint_kernel",
            }),
        );
        tx.send(decision).is_ok()
    }
}

pub struct DesktopPermissionPort {
    session_id: String,
    broker: KernelPermissionBroker,
    publisher: RawEventPublisher,
}

impl DesktopPermissionPort {
    pub fn new(
        session_id: impl Into<String>,
        broker: KernelPermissionBroker,
        publisher: RawEventPublisher,
    ) -> Self {
        Self {
            session_id: session_id.into(),
            broker,
            publisher,
        }
    }

    fn is_safe_in_smart_mode(intents: &[PermissionIntent]) -> bool {
        intents.iter().all(|intent| match intent {
            PermissionIntent::ReadPath { .. } => true,
            PermissionIntent::ExecShell { command, .. } => {
                matches!(classify_command_safety(command), CommandSafety::SafeReadOnly)
            }
            _ => false,
        })
    }
}

#[async_trait]
impl PermissionPort for DesktopPermissionPort {
    async fn authorize(&self, req: PermissionRequest) -> ApprovalDecision {
        let effective_policy = self.broker.effective_policy(&self.session_id, req.policy);
        match effective_policy {
            BashPermissionPolicy::AutoApprove => return ApprovalDecision::Allow,
            BashPermissionPolicy::Smart if Self::is_safe_in_smart_mode(&req.intents) => {
                return ApprovalDecision::Allow;
            }
            _ => {}
        }

        let (tx, rx) = oneshot::channel();
        self.broker
            .pending
            .insert(req.call_id.clone(), (tx, Arc::clone(&self.publisher)));

        let resources: Vec<String> = req
            .intents
            .iter()
            .map(|intent| match intent {
                PermissionIntent::ReadPath { path }
                | PermissionIntent::WritePath { path }
                | PermissionIntent::DeletePath { path } => path.clone(),
                PermissionIntent::ExecShell { command, .. } => command.clone(),
                PermissionIntent::Network { target } => target.clone(),
                PermissionIntent::Subagent { preset_id } => format!("subagent:{preset_id}"),
                PermissionIntent::Custom { action, detail } => format!("{action}: {detail}"),
            })
            .collect();

        (self.publisher)(
            "flint-kernel://permission-request",
            json!({
                "sessionId": self.session_id,
                "callId": req.call_id,
                "toolName": req.tool_name,
                "description": req.description,
                "intents": req.intents,
            }),
        );

        // Also emit canonical FlowChat `permission://event` so existing approval UI cards render
        // and reply via `respond_permission` seamlessly.
        (self.publisher)(
            "permission://event",
            json!({
                "event": "asked",
                "request": {
                    "requestId": req.call_id,
                    "roundId": "",
                    "order": 0,
                    "toolCallId": req.call_id,
                    "projectId": "",
                    "sessionId": self.session_id,
                    "agentId": "flint-kernel",
                    "action": req.tool_name,
                    "resources": resources,
                    "saveResources": [],
                    "source": "flint_kernel",
                    "displayMetadata": {
                        "description": req.description,
                        "toolName": req.tool_name,
                    }
                }
            }),
        );

        match rx.await {
            Ok(decision) => decision,
            Err(_) => {
                self.broker.pending.remove(&req.call_id);
                ApprovalDecision::Deny("permission request channel closed".to_string())
            }
        }
    }
}

/// Bridges `flint-kernel`'s `CheckpointPort` onto Desktop's Git `TurnCheckpointService`.
pub struct DesktopCheckpointPort {
    service: Arc<TurnCheckpointService>,
    workspace_id: String,
    workspace_path: PathBuf,
    is_remote: bool,
}

impl DesktopCheckpointPort {
    pub fn new(
        service: Arc<TurnCheckpointService>,
        workspace_id: impl Into<String>,
        workspace_path: impl Into<PathBuf>,
        is_remote: bool,
    ) -> Self {
        Self {
            service,
            workspace_id: workspace_id.into(),
            workspace_path: workspace_path.into(),
            is_remote,
        }
    }
}

#[async_trait]
impl CheckpointPort for DesktopCheckpointPort {
    async fn capture_boundary(
        &self,
        session_id: &str,
        turn_id: &str,
        turn_index: u64,
        boundary: CheckpointBoundary,
    ) -> Option<String> {
        if self.is_remote {
            return None;
        }
        let service = Arc::clone(&self.service);
        let req = CreateCheckpointRequest {
            session_id: session_id.to_string(),
            workspace_id: self.workspace_id.clone(),
            workspace_path: self.workspace_path.clone(),
            turn_id: turn_id.to_string(),
            turn_index: u32::try_from(turn_index).unwrap_or(u32::MAX),
            boundary: match boundary {
                CheckpointBoundary::BeforeTurn => TurnCheckpointBoundary::BeforeTurn,
                CheckpointBoundary::AfterTurn => TurnCheckpointBoundary::AfterTurn,
            },
        };
        match tokio::task::spawn_blocking(move || service.create_checkpoint(&req)).await {
            Ok(Ok(record)) => Some(record.checkpoint_id),
            Ok(Err(err)) => {
                log::warn!("flint-kernel checkpoint capture failed: {err}");
                None
            }
            Err(err) => {
                log::warn!("flint-kernel checkpoint task join error: {err}");
                None
            }
        }
    }
}

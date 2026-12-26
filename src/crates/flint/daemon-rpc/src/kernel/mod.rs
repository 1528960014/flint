//! Zero-Tauri `flint-kernel` + `flint-harness` execution runtime and JSON-RPC command pack
//! for `flint-daemon`.
//!
//! Connects the Electron shell and FlowChat UI directly to `flint-kernel` without any Tauri or
//! `openbitfun-*` dependencies:
//! - [`DaemonModelCatalog`]: `ModelCatalogPort` backed by `ConfigStore` (`ai.models`,
//!   `ai.default_models`, `ai.providers`, `ai.proxy`) with env-var API key fallbacks across all
//!   four native wire protocols (OpenAI Responses, OpenAI Chat, Anthropic Messages, Gemini Native).
//! - [`DaemonEventBridge`]: 1:1 `EventSinkPort` translating `KernelEvent` streams into FlowChat
//!   `agentic://*` and `flint-kernel://*` events published over [`DaemonEventBus`].
//! - [`DaemonPermissionBroker`] & [`DaemonPermissionPort`]: interactive `PermissionPort` with
//!   oneshot approval waiters, per-session/per-turn policy modes (`ask`, `auto_approve`,
//!   `full_access`, `read_only`), and explicit session grants.
//! - [`DaemonUserInputBroker`] & [`DaemonUserInputPort`]: interactive `UserInputPort` for
//!   `AskUserQuestion` prompts and `submit_user_answer` resolution.
//! - [`DaemonKernelManager`]: hosts live `KernelSession`s, `DualInputQueue`s, `HarnessRegistry`,
//!   and JSONL `SessionTree` persistence under `<base_dir>/kernel_sessions/<session_id>/session.jsonl`.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicI32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, Weak};

use crate::ai_tools::{AiToolsStore, StoredTokenUsageRecord};
use crate::chat_ai::BoundedLruMap;
use openbitfun_agent_runtime::session_event_journal::{SessionEventBackfill, SessionEventJournal};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use base64::Engine as _;
use dashmap::DashMap;
use flint_harness::{HarnessPresetInfo, HarnessRegistry, StandardPresetOptions};
use flint_kernel::providers::StreamEvent;
use flint_kernel::shell::{classify_command_safety, CommandSafety};
use flint_kernel::{
    lazy_import_legacy_session_into_tree, ApprovalDecision, BashPermissionPolicy, CheckpointPort,
    DualInputQueue, EventSinkPort, ExtensionMountCtx, HostPorts, KernelConfig, KernelEvent,
    KernelExtension, KernelSession, KernelTool, ModelCatalogEntry,
    ModelCatalogPort, PermissionIntent, PermissionPort, PermissionRequest, ProviderKind,
    ResolvedModelConfig, ScopeId, SessionEntryKind, SessionTree, ToolCtx, ToolError, ToolExposure,
    ToolOutput, ToolUpdateSink, TreeNodeSummary, UserInputPort, UserQuestionItem,
    UserQuestionRequest, UserQuestionResponse,
};
use openbitfun_core::flint_checkpoint::TurnCheckpointService;
use openbitfun_events::{BackgroundCommandLifecycleInfo, SubagentParentInfo};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{oneshot, Mutex};

use crate::checkpoint_bridge::DaemonCheckpointPort;
use crate::config::{atomic_write_json, unwrap_request, ConfigStore};
use crate::sessions::{validate_session_id, SessionStore};
use crate::workspace::WorkspaceStore;
use crate::{DaemonEventBus, DaemonRouter};

/// Raw host event publisher callback used by [`DaemonEventBridge`] and [`DaemonPermissionPort`].
pub type RawEventPublisher = Arc<dyn Fn(&str, Value) + Send + Sync>;

/// Pluggable orchestration tool invoker registered on [`DaemonKernelManager`] to expose
/// `super_agent_*` / `memory_*` / `item_*` / `job_*` / `worker_*` tools to built-in
/// `flint-kernel` sessions.
pub type OrchestrationToolInvoker = Arc<
    dyn Fn(
            String,
            Value,
            Option<PathBuf>,
            String,
        ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>
        + Send
        + Sync,
>;

/// Optional pluggable hook generating a one-sentence follow-up prompt suggestion after a
/// settled turn `(session_id, turn_id, summary) -> Option<suggestion>`.
pub type PromptSuggestionHook = Arc<
    dyn Fn(String, String, String) -> Pin<Box<dyn Future<Output = Option<String>> + Send>>
        + Send
        + Sync,
>;

static EXEC_COMMAND_SESSION_SEQ: AtomicI32 = AtomicI32::new(1);

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn to_json_value(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|err| format!("Failed to serialize response: {err}"))
}

fn parse_request<T: for<'de> Deserialize<'de>>(params: &Value) -> Result<T, String> {
    let req = unwrap_request(params);
    serde_json::from_value(req.clone()).map_err(|err| format!("Invalid request parameters: {err}"))
}

pub(crate) const NATIVE_SSH_UNBOUND: &str = "Remote SSH workspace has no authenticated remote-only native execution port; refusing local execution";

// Inspect the wire scope before narrower execution DTOs discard it. A host
// without a connection id still requests SSH, it is not a local target.
pub(crate) fn has_explicit_ssh_scope(req: &Value) -> bool {
    [
        "remoteConnectionId",
        "remote_connection_id",
        "remoteSshHost",
        "remote_ssh_host",
    ]
    .iter()
    .any(|key| req.get(*key).is_some_and(|v| !v.is_null()))
        || [
            "workspaceId",
            "workspace_id",
            "projectWorkspaceId",
            "project_workspace_id",
        ]
        .iter()
        .any(|key| {
            req.get(*key)
                .and_then(Value::as_str)
                .is_some_and(|id| id.trim().starts_with("remote-ws-"))
        })
}

pub(crate) fn require_native_local_scope(req: &Value) -> Result<(), String> {
    if has_explicit_ssh_scope(req) {
        return Err(NATIVE_SSH_UNBOUND.into());
    }
    Ok(())
}

async fn parse_native_admission<T: for<'de> Deserialize<'de>>(params: &Value) -> Result<T, String> {
    require_native_execution_scope(unwrap_request(params)).await?;
    parse_request(params)
}

fn value_str<'a>(obj: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(s) = obj.get(*key).and_then(Value::as_str) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    None
}

fn value_u64(obj: &Value, keys: &[&str]) -> Option<u64> {
    for key in keys {
        if let Some(n) = obj.get(*key).and_then(Value::as_u64) {
            return Some(n);
        }
    }
    None
}

fn value_bool(obj: &Value, keys: &[&str]) -> Option<bool> {
    for key in keys {
        if let Some(b) = obj.get(*key).and_then(Value::as_bool) {
            return Some(b);
        }
    }
    None
}

fn env_var_non_empty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}


mod collab_sandbox;
mod event_bridge;
mod manager;
mod model_catalog;
mod permission;
mod rpc;
pub(crate) mod workspace_port;

pub use event_bridge::{DaemonEventBridge, TurnStartMetadata};
pub(crate) use event_bridge::DialogCancelStatus;
pub use manager::{
    map_agent_type_to_preset, DaemonKernelManager, KernelSessionSummary, OpenKernelSessionRequest,
    OrchestrationToolDef,
};
pub(crate) use manager::{
    attach_image_display_metadata, dialog_prompt, extract_image_parts, NativeExecutionSelection,
    SelectionGuard,
};
#[cfg(test)]
use manager::{
    kernel_child_bridge, kernel_child_link_payload, KernelJournalDirectory,
    MAX_IDLE_CACHED_SESSIONS, RECENT_REPLAY_JOURNALS,
};
use manager::SessionPermissionModeResponse;
pub use model_catalog::{DaemonModelCatalog, ModelReasoningSupport};
pub(crate) use model_catalog::ParsedProviderDefaults;
pub use permission::{
    DaemonPermissionBroker, DaemonPermissionMode, DaemonPermissionPort, DaemonUserInputBroker,
    DaemonUserInputPort, SessionPermissionGrant, VerifyExecAuthDecision,
};
pub use rpc::register_kernel_commands;
pub(crate) use workspace_port::{
    require_native_execution_scope, resolve_daemon_workspace_port, ResolvedDaemonWorkspace,
};

#[cfg(test)]
mod tests;

#[cfg(test)]
#[path = "../compaction_rpc_tests.rs"]
mod compaction_rpc_tests;

//! Flint Collab Room Daemon adapter (`collab_bridge`) for `flint-daemon-rpc`.
//!
//! Thin host adapter over the unified [`flint_collab_room::runtime::CollabRuntime`] that:
//! - Wires real production `@mention` execution directly to [`DaemonKernelManager::run_collab_readonly_turn`]
//!   with a host-constructed [`flint_harness::RoomExecutionContext`] (no RPC spoofing, no
//!   `DaemonRouter` reference cycle, no placeholder replies, no leaked session IDs or internal errors).
//! - Forwards live `collab://*` events to `DaemonEventBus`.
//! - Registers all 11 `collab_*` desktop RPC commands (failing loudly if Collab storage failed to open).

use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock, Weak};

use async_trait::async_trait;
use flint_collab_protocol::{
    AgentStatus, ArtifactRefPayload, AutopilotAction, AutopilotControlPayload, GitCollabMetadata,
    HandoffDispatchPayload, IdentityKeyPair, ItemOpAction, MentionTarget, MountedAgentInfo,
    RoomAccessTier, RoomPlaybook, SenderRole,
};
use flint_collab_room::runtime::{
    CollabAgentInvocation, CollabAgentInvoker, CollabEventSink, CollabRoomDetailResponse,
    CollabRuntime, RoomConnectionSnapshot, COLLAB_CONNECTION_EVENT, COLLAB_MESSAGE_EVENT,
    COLLAB_PRESENCE_EVENT, COLLAB_ROOM_UPDATED_EVENT,
};
use flint_collab_room::{
    CollabRoomManager, CreateInviteOutput, CreateRoomInput, DeleteDotEndpointOutput,
    DotBridgeControlInput, DotBridgeStatus, DotEndpointView, DotPromptTemplate,
    DotPromptTemplateQuery, DotThreadHopsRecord, PostMessageInput, RoomArtifactView,
    RoomAutopilotStateView, RoomHandoffView, RoomItemView, RoomJournal, RoomSummaryView,
    TimelineItem, UpdateAgentConfigInput, UpsertDotEndpointInput, COLLAB_DOT_BRIDGE_UPDATED_EVENT,
    COLLAB_DOT_PROGRESS_EVENT, validate_playbook_guide_path, validate_posix_relative_path,
};
use flint_harness::{Memory2ExtensionConfig, RoomExecutionContext};
use flint_memory2::MemoryAccessPolicy;
use flint_kernel::KernelTurnOutcome;
use openbitfun_acp::client::AcpClientPermissionMode;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::acp_bridge::{DaemonAcpBridge, DelegatedAcpTurnRequest};
use crate::collab_worktree::{
    checkout_room_artifact_worktree, collect_worktree_diff, ensure_room_worktree,
    list_room_worktrees, publish_worktree_artifact, room_branch_prefix, MAX_PLAYBOOK_GUIDE_BYTES,
    RoomWorktreeView, WorktreeDiffSnapshot,
};
use crate::config::unwrap_request;
use crate::kernel::DaemonKernelManager;
use crate::workspace::WorkspaceStore;
use crate::{DaemonEventBus, DaemonRouter};

pub use flint_collab_room::runtime::{
    CollabAgentInvocation as DaemonCollabAgentInvocation,
    CollabAgentInvoker as DaemonCollabAgentInvoker,
    CollabRoomDetailResponse as DaemonCollabRoomDetailResponse,
    RoomConnectionSnapshot as DaemonRoomConnectionSnapshot,
};

struct DaemonCollabEventSink {
    events: DaemonEventBus,
}

impl CollabEventSink for DaemonCollabEventSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events.emit(event, payload);
    }
}

/// Real production invoker wired directly to [`DaemonKernelManager`] kernel turns using a
/// `Weak` handle (zero reference cycle, P0-01, P0-02, P0-06, P2-05).
///
/// Phase 2 routing:
/// - `standard` engine + `L1 ReadOnly` (or stricter) -> `run_collab_readonly_turn`
///   (RoomIsolated hard isolation, unchanged).
/// - `standard` engine + `L2 SandboxWrite` -> the execution root is hard-locked to the room's
///   isolated managed worktree (`collab_worktree::ensure_room_worktree`) and the turn runs on
///   `run_collab_sandbox_write_turn` with the frozen L1+L2 tool allowlist.
/// - `acp` engine -> `DaemonAcpBridge::run_delegated_acp_turn` drives the mounted ACP client;
///   under L2 the `workspace_path` is set to that isolated managed worktree as a **soft constraint**
///   (unlike the `standard` engine's kernel-level tool allowlist and sandbox isolation).
/// - External (non `self_owned_trusted`) messages are already wrapped by the runtime via
///   `wrap_untrusted_peer_message_ex`; worktree & path boundaries never widen by trust class.
pub struct DaemonKernelCollabInvoker {
    kernel: Weak<DaemonKernelManager>,
    acp: RwLock<Option<Weak<DaemonAcpBridge>>>,
    workspaces: RwLock<Option<Arc<WorkspaceStore>>>,
    events: Arc<RwLock<Option<DaemonEventBus>>>,
}

impl DaemonKernelCollabInvoker {
    pub fn new(
        kernel: Weak<DaemonKernelManager>,
        events: Arc<RwLock<Option<DaemonEventBus>>>,
    ) -> Self {
        Self {
            kernel,
            acp: RwLock::new(None),
            workspaces: RwLock::new(None),
            events,
        }
    }

    /// Attaches the daemon ACP bridge (weak ref, zero reference cycle) for `acp` engine agents.
    pub fn set_acp_bridge(&self, acp: Weak<DaemonAcpBridge>) {
        *self.acp.write().unwrap_or_else(|e| e.into_inner()) = Some(acp);
    }

    /// Attaches the workspace store used to resolve ACP execution scopes.
    pub fn set_workspace_store(&self, workspaces: Option<Arc<WorkspaceStore>>) {
        *self.workspaces.write().unwrap_or_else(|e| e.into_inner()) = workspaces;
    }

    fn current_events(&self) -> DaemonEventBus {
        self.events
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .unwrap_or_else(|| DaemonEventBus::new(32))
    }

    /// Builds the RoomPlaybook + online-capabilities prompt prefix injected before every
    /// mounted-agent turn. Repo guide paths are validated POSIX-relative documentation paths
    /// (`.md`/`.mdx`/`.txt`) canonicalized strictly inside the bound workspace root (no symlinks
    /// escaping the root or targeting sensitive paths), capped at 16 KiB per file and at most 8
    /// files. Untrusted (non `self_owned_trusted`) rooms may only auto-load default safe root
    /// guides or non-hidden files under `docs/`.
    async fn build_prompt_prefix(invocation: &CollabAgentInvocation) -> String {
        let mut sections: Vec<String> = Vec::new();
        if let Some(playbook) = &invocation.playbook {
            let mut playbook_md = String::new();
            if !playbook.shared_rules_markdown.trim().is_empty() {
                playbook_md.push_str(playbook.shared_rules_markdown.trim());
                playbook_md.push('\n');
            }
            if !playbook.repo_guide_paths.is_empty()
                && !invocation.workspace_root.as_os_str().is_empty()
            {
                let Ok(canonical_root) = dunce::canonicalize(&invocation.workspace_root) else {
                    if !playbook_md.trim().is_empty() {
                        sections.push(format!("[Room Playbook]\n{}", playbook_md.trim()));
                    }
                    if !invocation.online_agent_capabilities.is_empty() {
                        sections.push(format!(
                            "[This host agent's advertised capabilities]\n{}",
                            invocation.online_agent_capabilities.join(", ")
                        ));
                    }
                    return if sections.is_empty() {
                        String::new()
                    } else {
                        format!("{}\n\n", sections.join("\n\n"))
                    };
                };
                for guide in playbook.repo_guide_paths.iter().take(8) {
                    let Ok(clean) =
                        validate_playbook_guide_path(guide, invocation.self_owned_trusted)
                    else {
                        continue; // invalid or disallowed guide paths are skipped fail-closed
                    };
                    let joined = canonical_root.join(PathBuf::from(&clean));
                    let Ok(canonical_file) = dunce::canonicalize(&joined) else {
                        continue;
                    };
                    // Reject symlinks escaping workspace_root or resolving to directories/special files.
                    if !canonical_file.starts_with(&canonical_root) {
                        continue;
                    }
                    let Ok(meta) = tokio::fs::metadata(&canonical_file).await else {
                        continue;
                    };
                    if !meta.is_file() {
                        continue;
                    }
                    // Re-validate the resolved relative path so an in-repo symlink cannot alias
                    // a safe name (e.g. `AGENTS.md`) to a sensitive or non-doc file.
                    let Ok(rel_after_canon) = canonical_file.strip_prefix(&canonical_root) else {
                        continue;
                    };
                    let rel_posix = rel_after_canon
                        .components()
                        .map(|c| c.as_os_str().to_string_lossy().into_owned())
                        .collect::<Vec<_>>()
                        .join("/");
                    if validate_playbook_guide_path(&rel_posix, invocation.self_owned_trusted)
                        .is_err()
                    {
                        continue;
                    }
                    let Ok(bytes) = tokio::fs::read(&canonical_file).await else {
                        continue;
                    };
                    let capped = &bytes[..bytes.len().min(MAX_PLAYBOOK_GUIDE_BYTES)];
                    let text = String::from_utf8_lossy(capped);
                    playbook_md.push_str(&format!("\n#### Repo guide `{clean}`\n{text}\n"));
                }
            }
            if !playbook_md.trim().is_empty() {
                sections.push(format!("[Room Playbook]\n{}", playbook_md.trim()));
            }
        }
        if !invocation.online_agent_capabilities.is_empty() {
            sections.push(format!(
                "[This host agent's advertised capabilities]\n{}",
                invocation.online_agent_capabilities.join(", ")
            ));
        }
        if sections.is_empty() {
            String::new()
        } else {
            format!("{}\n\n", sections.join("\n\n"))
        }
    }

    fn map_kernel_outcome(outcome: KernelTurnOutcome) -> Result<Option<String>, String> {
        match outcome {
            KernelTurnOutcome::Completed(reply) => {
                let trimmed = reply.trim();
                if trimmed.is_empty() {
                    Ok(None)
                } else {
                    Ok(Some(trimmed.to_string()))
                }
            }
            KernelTurnOutcome::Cancelled => Err("collab kernel turn cancelled".to_string()),
            KernelTurnOutcome::Aborted(reason) => {
                Err(format!("collab kernel turn aborted: {reason}"))
            }
            KernelTurnOutcome::StoppedMaxTurns(reason) => {
                Err(format!("collab kernel turn hit max turns: {reason}"))
            }
            KernelTurnOutcome::StoppedMaxCost(reason) => {
                Err(format!("collab kernel turn hit max cost: {reason}"))
            }
            KernelTurnOutcome::ContextFull(reason) => {
                Err(format!("collab kernel context full: {reason}"))
            }
            KernelTurnOutcome::Error(err) => Err(format!("collab kernel turn failed: {err}")),
        }
    }

    fn room_context(
        invocation: &CollabAgentInvocation,
        workspace_root: PathBuf,
    ) -> Result<RoomExecutionContext, String> {
        let ctx = RoomExecutionContext {
            room_id: invocation.room_id.clone(),
            room_agent_id: invocation.room_agent_id.clone(),
            room_memory_dir: invocation.room_memory_dir.clone(),
            workspace_root,
            allow_project_memory_read: invocation.allow_project_memory_read,
        };
        ctx.validate()?;
        Ok(ctx)
    }

    /// Resolves (idempotently) the room's isolated managed worktree for an L2 SandboxWrite turn.
    /// Never touches the main checkout; in-flight worktree state is reused unmodified.
    async fn ensure_l2_worktree(invocation: &CollabAgentInvocation) -> Result<PathBuf, String> {
        let repo_root = invocation.workspace_root.to_string_lossy().into_owned();
        if repo_root.trim().is_empty() {
            return Err(
                "L2 SandboxWrite requires a locally bound repository workspace for this agent"
                    .to_string(),
            );
        }
        let view =
            ensure_room_worktree(&repo_root, &invocation.room_id, &invocation.assistant_id, None)
                .await?;
        Ok(PathBuf::from(view.worktree_path))
    }

    async fn invoke_standard_turn(
        &self,
        kernel: &Arc<DaemonKernelManager>,
        invocation: &CollabAgentInvocation,
        prompt: String,
        events: DaemonEventBus,
    ) -> Result<Option<String>, String> {
        let turn_id = format!("collab_turn_{}", uuid::Uuid::new_v4().simple());
        let resolved_model = kernel
            .resolve_collab_assistant_model(&invocation.assistant_id)
            .await;
        let sandbox = invocation.effective_tier == RoomAccessTier::SandboxWrite;
        let workspace_root = if sandbox {
            Self::ensure_l2_worktree(invocation).await?
        } else {
            invocation.workspace_root.clone()
        };
        let room_ctx = Self::room_context(invocation, workspace_root)?;
        let outcome = if sandbox {
            // `self_owned_trusted` agents read memory under the owner's own local policy;
            // every other agent stays hard-locked to RoomIsolated room memory.
            let memory_cfg = if invocation.self_owned_trusted {
                Memory2ExtensionConfig {
                    workspace_root: Some(room_ctx.workspace_root.clone()),
                    prompt_budget_chars: 2400,
                    access_policy: MemoryAccessPolicy::Unrestricted,
                    explicit_roots: None,
                    ..Default::default()
                }
            } else {
                Memory2ExtensionConfig::for_collab_room(
                    invocation.room_id.clone(),
                    invocation.room_memory_dir.clone(),
                    Some(room_ctx.workspace_root.clone()),
                    invocation.allow_project_memory_read,
                )
            };
            kernel
                .run_collab_sandbox_write_turn(
                    invocation.local_session_id.clone(),
                    Some(turn_id),
                    prompt,
                    resolved_model,
                    room_ctx,
                    events,
                    memory_cfg,
                )
                .await?
        } else {
            kernel
                .run_collab_readonly_turn(
                    invocation.local_session_id.clone(),
                    Some(turn_id),
                    prompt,
                    resolved_model,
                    room_ctx,
                    events,
                )
                .await?
        };
        Self::map_kernel_outcome(outcome)
    }

    async fn invoke_acp_turn(
        &self,
        kernel: &Arc<DaemonKernelManager>,
        invocation: &CollabAgentInvocation,
        prompt: String,
    ) -> Result<Option<String>, String> {
        let acp = {
            self.acp
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
                .and_then(|weak| weak.upgrade())
        }
        .ok_or("daemon ACP bridge is not available for collab `acp` engine agents")?;
        let store = {
            self.workspaces
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
        }
        .ok_or("workspace store unavailable for collab `acp` engine agents")?;
        let client_id = invocation
            .acp_client_id
            .clone()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                format!(
                    "mounted ACP agent `{}` has no acpClientId configured",
                    invocation.room_agent_id
                )
            })?;
        let sandbox = invocation.effective_tier == RoomAccessTier::SandboxWrite;
        // L2 (ACP soft constraint): unlike the `standard` engine's kernel-level sandbox, ACP
        // relies on pointing the external ACP client's `workspace_path` at the managed worktree.
        let workspace_path = if sandbox {
            log::debug!(
                "collab ACP L2 turn uses soft managed-worktree workspace_path isolation (room={}, agent={})",
                invocation.room_id,
                invocation.room_agent_id
            );
            Some(Self::ensure_l2_worktree(invocation).await?.to_string_lossy().into_owned())
        } else {
            None
        };
        let request = DelegatedAcpTurnRequest {
            client_id,
            session_id: invocation.local_session_id.clone(),
            turn_id: format!("collab_acp_turn_{}", uuid::Uuid::new_v4().simple()),
            prompt,
            original_prompt: Some(invocation.raw_peer_message.clone()),
            assistant_workspace: None,
            workspace_id: None,
            workspace_path,
            model_id: kernel
                .resolve_collab_assistant_model(&invocation.assistant_id)
                .await,
            profile_dir: None,
            reasoning_preset: None,
            fast_mode: None,
            session_name: Some(format!("Collab Room {}", invocation.room_id)),
            timeout_seconds: None,
            // Headless room worker: never blocks on an interactive approval mailbox.
            is_worker_session: true,
            permission_ceiling: Some(if sandbox {
                AcpClientPermissionMode::AllowOnce
            } else {
                AcpClientPermissionMode::ReadOnly
            }),
        };
        let events = self.current_events();
        let reply = acp.run_delegated_acp_turn(request, &store, &events).await?;
        let trimmed = reply.trim();
        if trimmed.is_empty() {
            Ok(None)
        } else {
            Ok(Some(trimmed.to_string()))
        }
    }
}

#[async_trait]
impl CollabAgentInvoker for DaemonKernelCollabInvoker {
    async fn invoke(&self, invocation: CollabAgentInvocation) -> Result<Option<String>, String> {
        // Hard fail-closed gate: only tiers that allow agent triggers execute turns.
        if !invocation.effective_tier.allows_agent_trigger() {
            return Ok(None);
        }
        let kernel = self
            .kernel
            .upgrade()
            .ok_or_else(|| "daemon kernel manager is no longer available".to_string())?;
        let prefix = Self::build_prompt_prefix(&invocation).await;
        let prompt = match invocation.role_preset.as_deref() {
            Some("builder") => format!(
                "{prefix}[Mounted role focus: Builder / Implementation specialist]\n{}",
                invocation.wrapped_peer_message
            ),
            Some("reviewer") => format!(
                "{prefix}[Mounted role focus: Independent Code Reviewer — focus on bugs, risks, and edge cases]\n{}",
                invocation.wrapped_peer_message
            ),
            _ => format!("{prefix}{}", invocation.wrapped_peer_message),
        };
        if invocation.engine_type.eq_ignore_ascii_case("acp") {
            self.invoke_acp_turn(&kernel, &invocation, prompt).await
        } else {
            let events = self.current_events();
            self.invoke_standard_turn(&kernel, &invocation, prompt, events)
                .await
        }
    }
}

/// Thin Daemon wrapper around the unified [`CollabRuntime`].
pub struct CollabBridge {
    runtime: Arc<CollabRuntime>,
    workspaces: RwLock<Option<Arc<WorkspaceStore>>>,
    events: Arc<RwLock<Option<DaemonEventBus>>>,
    acp: RwLock<Option<Weak<DaemonAcpBridge>>>,
}

impl CollabBridge {
    pub fn new(user_data_dir: impl AsRef<Path>) -> Result<Self, String> {
        let runtime = Arc::new(CollabRuntime::open(user_data_dir, "daemon")?);
        Ok(Self {
            runtime,
            workspaces: RwLock::new(None),
            events: Arc::new(RwLock::new(None)),
            acp: RwLock::new(None),
        })
    }

    pub fn with_identity(
        user_data_dir: impl AsRef<Path>,
        identity: IdentityKeyPair,
    ) -> Result<Self, String> {
        let runtime = Arc::new(CollabRuntime::open_with_identity(
            user_data_dir,
            identity,
            "daemon",
        )?);
        Ok(Self {
            runtime,
            workspaces: RwLock::new(None),
            events: Arc::new(RwLock::new(None)),
            acp: RwLock::new(None),
        })
    }

    pub fn runtime(&self) -> &Arc<CollabRuntime> {
        &self.runtime
    }

    pub fn manager(&self) -> &Arc<CollabRoomManager> {
        self.runtime.manager()
    }

    pub fn device_id(&self) -> String {
        self.runtime.device_id()
    }

    pub fn set_invoker(&self, invoker: Arc<dyn CollabAgentInvoker>) {
        self.runtime.set_invoker(invoker);
    }

    pub fn set_owner_online(&self, online: bool) {
        self.runtime.set_owner_online(online);
    }

    pub fn set_owner_online_for(&self, ttl: std::time::Duration) {
        self.runtime.set_owner_online_for(ttl);
    }

    pub fn touch_owner_activity(&self) {
        self.runtime.touch_owner_activity();
    }

    pub fn is_owner_online(&self) -> bool {
        self.runtime.is_owner_online()
    }

    /// Attach the real `DaemonKernelManager` (weak ref), `WorkspaceStore`, and `DaemonEventBus`
    /// at daemon startup, keep offline until owner activity, and auto-connect active & pending rooms.
    pub fn start_with_kernel(
        self: &Arc<Self>,
        kernel: &Arc<DaemonKernelManager>,
        workspaces: Option<Arc<WorkspaceStore>>,
        _legacy_fallback: Option<PathBuf>,
        events: DaemonEventBus,
    ) {
        *self.events.write().unwrap_or_else(|e| e.into_inner()) = Some(events.clone());
        self.runtime
            .set_event_sink(Arc::new(DaemonCollabEventSink { events }));
        let invoker = Arc::new(DaemonKernelCollabInvoker::new(
            Arc::downgrade(kernel),
            Arc::clone(&self.events),
        ));
        if let Some(acp) = self.acp.read().unwrap_or_else(|e| e.into_inner()).clone() {
            invoker.set_acp_bridge(acp);
        }
        invoker.set_workspace_store(workspaces.clone());
        self.runtime.set_invoker(invoker);
        *self.workspaces.write().unwrap_or_else(|e| e.into_inner()) = workspaces;
        self.runtime.start_auto_connect();
    }

    /// Attaches the daemon ACP bridge (weak ref) BEFORE `start_with_kernel` so `acp` engine
    /// collab agents execute through `DaemonAcpBridge::run_delegated_acp_turn`.
    pub fn set_acp_bridge(&self, acp: Weak<DaemonAcpBridge>) {
        *self.acp.write().unwrap_or_else(|e| e.into_inner()) = Some(acp);
    }

    pub async fn shutdown(&self) {
        self.runtime.set_owner_online(false);
        self.runtime.shutdown().await;
    }

    pub fn connection_snapshot(&self, room_id: &str) -> RoomConnectionSnapshot {
        self.runtime.connection_snapshot(room_id)
    }

    pub fn list_rooms(&self) -> Result<Vec<RoomSummaryView>, String> {
        self.runtime.list_rooms()
    }

    pub fn get_room(
        &self,
        room_id: &str,
        thread_id: Option<&str>,
        limit: usize,
    ) -> Result<CollabRoomDetailResponse, String> {
        self.runtime.get_room(room_id, thread_id, limit)
    }

    pub async fn create_room(
        self: &Arc<Self>,
        input: CreateRoomInput,
    ) -> Result<RoomSummaryView, String> {
        self.runtime.create_room(input).await
    }

    pub fn create_invite(
        &self,
        room_id: &str,
        ttl_secs: u64,
        share_history: bool,
        relay_urls: Option<Vec<String>>,
    ) -> Result<CreateInviteOutput, String> {
        self.runtime
            .create_invite(room_id, ttl_secs, share_history, relay_urls)
    }

    pub async fn join_room(
        self: &Arc<Self>,
        invite_uri: &str,
        display_name: &str,
    ) -> Result<RoomSummaryView, String> {
        self.runtime.join_room(invite_uri, display_name).await
    }

    pub async fn leave_room(&self, room_id: &str) -> Result<RoomSummaryView, String> {
        self.runtime.leave_room(room_id).await
    }

    pub async fn unmount_agent(
        &self,
        room_id: &str,
        room_agent_id: &str,
    ) -> Result<RoomSummaryView, String> {
        self.runtime.unmount_agent(room_id, room_agent_id).await
    }

    pub async fn rename_room(
        &self,
        room_id: &str,
        name: String,
        description: Option<String>,
    ) -> Result<RoomSummaryView, String> {
        self.runtime.rename_room(room_id, name, description).await
    }

    pub async fn delete_room(&self, room_id: &str) -> Result<(), String> {
        self.runtime.delete_room(room_id).await
    }

    pub async fn cancel_mention(
        &self,
        room_id: &str,
        room_agent_id: Option<&str>,
    ) -> usize {
        self.runtime
            .cancel_room_mentions_for_agent(room_id, room_agent_id)
            .await
    }

    pub async fn send_message(
        &self,
        room_id: &str,
        input: PostMessageInput,
    ) -> Result<TimelineItem, String> {
        self.runtime.send_message(room_id, input).await
    }

    pub async fn mount_agent(
        &self,
        room_id: &str,
        agent: MountedAgentInfo,
    ) -> Result<RoomSummaryView, String> {
        self.runtime.mount_agent(room_id, agent).await
    }

    pub async fn mount_agent_in_workspace(
        &self,
        room_id: &str,
        agent: MountedAgentInfo,
        root: Option<PathBuf>,
    ) -> Result<RoomSummaryView, String> {
        self.runtime
            .mount_agent_in_workspace(room_id, agent, root)
            .await
    }

    pub async fn update_agent_tier(
        &self,
        room_id: &str,
        room_agent_id: &str,
        access_tier: RoomAccessTier,
        offline_access_tier: Option<RoomAccessTier>,
        allow_project_memory_read: Option<bool>,
    ) -> Result<RoomSummaryView, String> {
        self.runtime
            .update_agent_tier(
                room_id,
                room_agent_id,
                access_tier,
                offline_access_tier,
                allow_project_memory_read,
            )
            .await
    }

    pub async fn remove_member(
        &self,
        room_id: &str,
        target_device_id: &str,
    ) -> Result<RoomSummaryView, String> {
        self.runtime.remove_member(room_id, target_device_id).await
    }

    pub async fn connect_room(
        self: &Arc<Self>,
        room_id: &str,
        relay_url_override: Option<String>,
    ) -> Result<RoomConnectionSnapshot, String> {
        self.runtime.connect_room(room_id, relay_url_override).await
    }

    pub async fn disconnect_room(&self, room_id: &str) {
        self.runtime.disconnect_room(room_id).await;
    }

    pub async fn dot_bridge_status(&self) -> Result<DotBridgeStatus, String> {
        self.runtime.dot_bridge().status().await
    }

    pub async fn dot_bridge_control(
        &self,
        input: DotBridgeControlInput,
    ) -> Result<DotBridgeStatus, String> {
        self.runtime.dot_bridge().control(input).await
    }

    pub async fn list_dot_endpoints(&self) -> Result<Vec<DotEndpointView>, String> {
        self.runtime.dot_bridge().list_endpoints().await
    }

    pub async fn upsert_dot_endpoint(
        &self,
        input: UpsertDotEndpointInput,
    ) -> Result<DotEndpointView, String> {
        self.runtime.dot_bridge().upsert_endpoint(input).await
    }

    pub fn delete_dot_endpoint(&self, endpoint_slug: &str) -> Result<DeleteDotEndpointOutput, String> {
        self.runtime.dot_bridge().delete_endpoint(endpoint_slug)
    }

    pub fn reset_thread_hops(
        &self,
        room_id: &str,
        thread_key: Option<&str>,
    ) -> Result<DotThreadHopsRecord, String> {
        self.runtime
            .dot_bridge()
            .reset_thread_hops(room_id, thread_key)
    }

    pub fn get_dot_prompt_templates(
        &self,
        query: &DotPromptTemplateQuery,
    ) -> Vec<DotPromptTemplate> {
        self.runtime.dot_bridge().prompt_templates(query)
    }

    // -----------------------------------------------------------------------
    // Phase 2: playbook / item board / artifacts / managed worktrees / handoffs / autopilot.
    // These are the stable public surface Lane 3 (`mcp_orchestration.rs`) calls directly.
    // -----------------------------------------------------------------------

    fn open_room_journal(&self, room_id: &str) -> Result<RoomJournal, String> {
        let path = self
            .manager()
            .journal_path_checked(room_id)
            .map_err(|e| e.to_string())?;
        RoomJournal::open(path).map_err(|e| e.to_string())
    }

    /// Resolves the root of an authorized local (non-remote, non-assistant) workspace.
    pub async fn resolve_local_workspace_root(&self, workspace_id: &str) -> Result<PathBuf, String> {
        let store = self
            .workspaces
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .ok_or_else(|| "workspace store unavailable".to_string())?;
        let ws = store
            .find_workspace_any(workspace_id)
            .await
            .filter(|w| {
                w.id == workspace_id
                    && w.is_available
                    && w.workspace_kind == "normal"
                    && w.assistant_id.is_none()
                    && !w.has_remote_identity()
            })
            .ok_or_else(|| "expected an authorized local workspace".to_string())?;
        Ok(PathBuf::from(ws.root_path))
    }

    fn repo_root_str(workspace_id: Option<&str>, root: &Path) -> Result<String, String> {
        let id = workspace_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "workspaceId is required for this collab worktree operation".to_string())?;
        let _ = id;
        let s = root.to_string_lossy().into_owned();
        if s.trim().is_empty() {
            return Err("workspace root is empty".to_string());
        }
        Ok(s)
    }

    /// Phase 2: update the room playbook (repo guide paths + shared rules) and broadcast `room.meta`.
    /// Empty inputs clear the playbook.
    pub async fn update_playbook(
        &self,
        room_id: &str,
        repo_guide_paths: Vec<String>,
        shared_rules_markdown: String,
    ) -> Result<RoomSummaryView, String> {
        for path in &repo_guide_paths {
            validate_playbook_guide_path(path, true).map_err(|e| e.to_string())?;
        }
        let _ = validate_posix_relative_path;
        let playbook = if repo_guide_paths.is_empty() && shared_rules_markdown.trim().is_empty() {
            None
        } else {
            Some(RoomPlaybook {
                repo_guide_paths,
                shared_rules_markdown,
            })
        };
        self.runtime.update_playbook(room_id, playbook).await
    }

    /// Phase 2: post an `item.op` board op and return the projected [`RoomItemView`].
    pub async fn room_item_op(
        &self,
        room_id: &str,
        action: ItemOpAction,
        item_id: Option<String>,
        title: Option<String>,
        status: Option<String>,
        assignee: Option<String>,
        note: Option<String>,
    ) -> Result<RoomItemView, String> {
        let item_id = item_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("item_{}", uuid::Uuid::new_v4().simple()));
        self.runtime
            .post_item_op(
                room_id,
                flint_collab_protocol::ItemOpPayload {
                    action,
                    item_id: item_id.clone(),
                    title,
                    status,
                    assignee,
                    note,
                },
            )
            .await?;
        let journal = self.open_room_journal(room_id)?;
        journal
            .list_items()
            .map_err(|e| e.to_string())?
            .into_iter()
            .find(|item| item.item_id == item_id)
            .ok_or_else(|| format!("item `{item_id}` was not projected after the op"))
    }

    /// Phase 2: auto-commit + (optional) push the room's primary managed worktree, post an
    /// `artifact.ref` room event, and return the projected [`RoomArtifactView`].
    pub async fn publish_room_artifact(
        &self,
        room_id: &str,
        workspace_id: Option<&str>,
        thread_id: Option<String>,
        summary: String,
        auto_commit: bool,
        push_branch: bool,
    ) -> Result<RoomArtifactView, String> {
        let root = self.resolve_local_workspace_root(workspace_id.ok_or_else(|| "workspaceId is required to publish a room artifact".to_string())?).await?;
        let repo_root = Self::repo_root_str(workspace_id, &root)?;
        let worktrees = list_room_worktrees(&repo_root, room_id).await?;
        let view = worktrees.first().ok_or_else(|| {
            "no managed room worktree yet; trigger a SandboxWrite agent turn first".to_string()
        })?.clone();
        let out = publish_worktree_artifact(
            &repo_root,
            &view.worktree_path,
            &summary,
            auto_commit,
            push_branch,
        )
        .await?;
        let item = self
            .runtime
            .post_artifact_ref(
                room_id,
                ArtifactRefPayload {
                    thread_id,
                    git_remote_ref: push_branch.then(|| format!("origin/{}", out.branch)),
                    branch: Some(out.branch),
                    commit_sha: Some(out.commit_sha),
                    diff_stats: Some(out.diff_stats),
                    summary: summary.clone(),
                    relative_paths: out.relative_paths,
                    sender_agent_id: None,
                },
            )
            .await?;
        let journal = self.open_room_journal(room_id)?;
        journal
            .list_artifacts()
            .map_err(|e| e.to_string())?
            .into_iter()
            .find(|a| a.event_id == item.event_id)
            .ok_or_else(|| "artifact view was not projected".to_string())
    }

    /// Phase 2: list every room-managed isolated worktree with live dirty/HEAD/ahead metadata.
    pub async fn room_worktree_status(
        &self,
        room_id: &str,
        workspace_id: Option<&str>,
    ) -> Result<Vec<RoomWorktreeView>, String> {
        let root = self.resolve_local_workspace_root(workspace_id.ok_or_else(|| "workspaceId is required to inspect room worktrees".to_string())?).await?;
        let repo_root = Self::repo_root_str(workspace_id, &root)?;
        list_room_worktrees(&repo_root, room_id).await
    }

    /// Phase 2: diff an artifact branch/commit belonging to `room_id` against `base_ref`.
    /// Fail-closed: rejects refs/commits that are not projected in this room's artifacts or
    /// managed worktrees (and refuses local paths or option-like refs).
    pub async fn room_artifact_diff(
        &self,
        room_id: &str,
        workspace_id: Option<&str>,
        commit_sha: Option<&str>,
        branch: Option<&str>,
        base_ref: Option<&str>,
    ) -> Result<WorktreeDiffSnapshot, String> {
        let trimmed_room = room_id.trim();
        if trimmed_room.is_empty() {
            return Err("roomId is required to diff room artifacts".to_string());
        }
        let req_sha = commit_sha.map(str::trim).filter(|s| !s.is_empty());
        let req_branch = branch.map(str::trim).filter(|s| !s.is_empty());
        if req_sha.is_none() && req_branch.is_none() {
            return Err("commitSha or branch is required".to_string());
        }
        if let Some(s) = req_sha {
            if s.starts_with('-') || Path::new(s).is_dir() {
                return Err("invalid commitSha for room artifact diff".to_string());
            }
        }
        if let Some(b) = req_branch {
            if b.starts_with('-') || b.contains("..") || Path::new(b).is_dir() {
                return Err("invalid branch for room artifact diff".to_string());
            }
        }
        let req_base = base_ref.map(str::trim).filter(|s| !s.is_empty());
        if let Some(base) = req_base {
            if base.starts_with('-') || base.contains("..") || Path::new(base).is_dir() {
                return Err("invalid baseRef for room artifact diff".to_string());
            }
        }
        let root = self
            .resolve_local_workspace_root(
                workspace_id.ok_or_else(|| "workspaceId is required to diff room artifacts".to_string())?,
            )
            .await?;
        let repo_root = Self::repo_root_str(workspace_id, &root)?;

        // Scope check: target ref/commit MUST belong to this room's artifact ledger or worktrees.
        let artifacts = {
            let journal = self.open_room_journal(trimmed_room)?;
            journal.list_artifacts().map_err(|e| e.to_string())?
        };
        let worktrees = list_room_worktrees(&repo_root, trimmed_room)
            .await
            .unwrap_or_default();
        let branch_prefix = room_branch_prefix(trimmed_room);

        let authorized_by_artifact = artifacts.iter().any(|art| {
            let sha_ok = match req_sha {
                Some(sha) => art.commit_sha.as_deref() == Some(sha),
                None => true,
            };
            let branch_ok = match req_branch {
                Some(br) => {
                    let remote_alt = format!("origin/{br}");
                    art.branch.as_deref() == Some(br)
                        || art.git_remote_ref.as_deref() == Some(br)
                        || art.git_remote_ref.as_deref() == Some(remote_alt.as_str())
                }
                None => true,
            };
            sha_ok && branch_ok
        });
        let authorized_by_worktree = worktrees.iter().any(|wt| {
            let sha_ok = match req_sha {
                Some(sha) => wt.head_sha.as_deref() == Some(sha),
                None => true,
            };
            let branch_ok = match req_branch {
                Some(br) => {
                    let stripped = br.strip_prefix("origin/").unwrap_or(br);
                    wt.branch == br || wt.branch == stripped
                }
                None => true,
            };
            sha_ok && branch_ok
        });
        let authorized_by_room_branch = req_sha.is_none()
            && req_branch.is_some_and(|br| {
                let stripped = br.strip_prefix("origin/").unwrap_or(br);
                stripped.starts_with(&branch_prefix)
            });

        if !authorized_by_artifact && !authorized_by_worktree && !authorized_by_room_branch {
            return Err(format!(
                "artifact ref does not belong to collab room '{trimmed_room}'"
            ));
        }

        let target = req_sha.or(req_branch).unwrap().to_string();
        collect_worktree_diff(&repo_root, &target, req_base).await
    }

    /// Phase 2: create a read/review worktree for a published artifact branch or commit.
    pub async fn checkout_room_artifact_worktree_view(
        &self,
        room_id: &str,
        workspace_id: Option<&str>,
        branch: Option<&str>,
        commit_sha: Option<&str>,
        label: Option<&str>,
    ) -> Result<RoomWorktreeView, String> {
        let root = self.resolve_local_workspace_root(workspace_id.ok_or_else(|| "workspaceId is required to checkout an artifact worktree".to_string())?).await?;
        let repo_root = Self::repo_root_str(workspace_id, &root)?;
        checkout_room_artifact_worktree(
            &repo_root,
            room_id,
            label.unwrap_or("artifact"),
            branch,
            commit_sha,
            label,
        )
        .await
    }

    /// Phase 2: dispatch a handoff to `target_agent_id`; locally mounted targets execute the
    /// objective through the durable handoff dispatcher with the agent's engine routing.
    pub async fn dispatch_room_handoff(
        &self,
        room_id: &str,
        autopilot_run_id: Option<String>,
        target_agent_id: String,
        objective: String,
        expected_action: Option<String>,
        done_criteria: Vec<String>,
        artifact_refs: Vec<String>,
        summary: Option<String>,
    ) -> Result<RoomHandoffView, String> {
        let explicit_run_id = autopilot_run_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        // Manual handoffs (no explicit autopilotRunId) must never advance an active Autopilot run's
        // hop counter or stagnation counter.
        let is_manual = explicit_run_id.is_none();
        let run_id = explicit_run_id.unwrap_or_else(|| format!("manual_{}", uuid::Uuid::new_v4().simple()));
        let hop_index = if is_manual {
            0
        } else {
            let journal = self.open_room_journal(room_id)?;
            journal
                .get_autopilot_state()
                .map_err(|e| e.to_string())?
                .and_then(|state| {
                    let next = state.current_hop.saturating_add(1);
                    (state.autopilot_run_id == run_id).then_some(next)
                })
                .unwrap_or(0)
        };
        let handoff_id = format!("ho_{}", uuid::Uuid::new_v4().simple());
        self.runtime
            .dispatch_handoff(
                room_id,
                HandoffDispatchPayload {
                    handoff_id: handoff_id.clone(),
                    autopilot_run_id: run_id,
                    hop_index,
                    target_agent_id,
                    objective,
                    expected_action: expected_action.unwrap_or_default(),
                    done_criteria,
                    summary: summary.unwrap_or_default(),
                    artifact_refs,
                    is_manual,
                },
            )
            .await?;
        let journal = self.open_room_journal(room_id)?;
        journal
            .list_handoffs()
            .map_err(|e| e.to_string())?
            .into_iter()
            .find(|h| h.handoff_id == handoff_id)
            .ok_or_else(|| "handoff view was not projected".to_string())
    }

    /// Phase 2: control the room Autopilot (Start/Pause/Resume/Stop) and return the projected
    /// [`RoomAutopilotStateView`].
    pub async fn control_room_autopilot(
        &self,
        room_id: &str,
        action: AutopilotAction,
        autopilot_run_id: Option<String>,
        max_handoff_hops: Option<u32>,
        goal: Option<String>,
    ) -> Result<RoomAutopilotStateView, String> {
        let run_id = autopilot_run_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("ap_{}", uuid::Uuid::new_v4().simple()));
        self.runtime
            .control_autopilot(
                room_id,
                AutopilotControlPayload {
                    autopilot_run_id: run_id,
                    action,
                    max_handoff_hops,
                    goal,
                },
            )
            .await?;
        let journal = self.open_room_journal(room_id)?;
        journal
            .get_autopilot_state()
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "autopilot state was not projected".to_string())
    }

    /// Phase 2 mount: accepts SandboxWrite tiers + ACP/extended fields. Phase-1-safe agents may
    /// bind a project root; SandboxWrite mounts cannot bind a fresh root (Lane 1 engine keeps
    /// root binding Phase-1-strict) — mount ReadOnly with the workspace first, then upgrade the
    /// tier via [`Self::update_agent_tier_extended`] which preserves the binding.
    pub async fn mount_agent_extended(
        &self,
        room_id: &str,
        agent: MountedAgentInfo,
        root: Option<PathBuf>,
    ) -> Result<RoomSummaryView, String> {
        let sandbox = agent.access_tier.allows_sandbox_write()
            || agent.offline_access_tier.allows_sandbox_write();
        match (sandbox, root) {
            (false, root) => self.runtime.mount_agent_in_workspace(room_id, agent, root).await,
            (true, None) => self.runtime.mount_agent_extended(room_id, agent).await,
            (true, Some(_)) => Err(
                "mount SandboxWrite agents without workspaceId first, then upgrade the tier via collab_update_agent_tier to preserve the workspace binding"
                    .to_string(),
            ),
        }
    }

    /// Phase 2 tier update. SandboxWrite targets use the extended re-mount path (the Lane 1
    /// engine keeps `update_agent_tier` Phase-1-strict), preserving the agent's workspace
    /// binding and merging optional extended config fields.
    #[allow(clippy::too_many_arguments)]
    pub async fn update_agent_tier_extended(
        &self,
        room_id: &str,
        room_agent_id: &str,
        access_tier: RoomAccessTier,
        offline_access_tier: Option<RoomAccessTier>,
        allow_project_memory_read: Option<bool>,
        config: Option<UpdateAgentConfigInput>,
    ) -> Result<RoomSummaryView, String> {
        let sandbox_target = access_tier.allows_sandbox_write()
            || offline_access_tier.as_ref().is_some_and(|t| t.allows_sandbox_write());
        if !sandbox_target {
            let summary = self
                .runtime
                .update_agent_tier(
                    room_id,
                    room_agent_id,
                    access_tier,
                    offline_access_tier,
                    allow_project_memory_read,
                )
                .await?;
            if let Some(cfg) = config {
                return self
                    .runtime
                    .update_agent_config(room_id, room_agent_id, cfg)
                    .await;
            }
            return Ok(summary);
        }
        // Extended re-mount with the merged grant (preserves the workspace binding).
        let grants = self
            .runtime
            .manager()
            .list_local_agent_grants(room_id)
            .map_err(|e| e.to_string())?;
        let mut agent = grants
            .into_iter()
            .find(|a| a.room_agent_id == room_agent_id)
            .ok_or_else(|| format!("local agent grant `{room_agent_id}` not found"))?;
        agent.access_tier = access_tier;
        if let Some(off) = offline_access_tier {
            agent.offline_access_tier = off;
        }
        if let Some(allow) = allow_project_memory_read {
            agent.allow_project_memory_read = allow;
        }
        if let Some(cfg) = config {
            if let Some(name) = cfg.display_name {
                agent.display_name = name;
            }
            if let Some(tags) = cfg.role_tags {
                agent.role_tags = tags;
            }
            if let Some(preset) = cfg.role_preset {
                agent.role_preset = preset;
            }
            if let Some(acp) = cfg.acp_client_id {
                agent.acp_client_id = acp;
            }
            if let Some(caps) = cfg.capabilities {
                agent.capabilities = caps;
            }
            if let Some(trusted) = cfg.self_owned_trusted {
                agent.self_owned_trusted = trusted;
            }
            if let Some(allow) = cfg.allow_project_memory_read {
                agent.allow_project_memory_read = allow;
            }
        }
        self.runtime.mount_agent_extended(room_id, agent).await
    }

    /// Phase 2: update extended config (display name, role tags/preset, ACP client id,
    /// capabilities, self-owned trust flag) of a locally mounted agent.
    pub async fn update_agent_config(
        &self,
        room_id: &str,
        room_agent_id: &str,
        input: UpdateAgentConfigInput,
    ) -> Result<RoomSummaryView, String> {
        self.runtime
            .update_agent_config(room_id, room_agent_id, input)
            .await
    }
}

// Re-export event constants for callers.
pub const EVENT_ROOM_UPDATED: &str = COLLAB_ROOM_UPDATED_EVENT;
pub const EVENT_MESSAGE: &str = COLLAB_MESSAGE_EVENT;
pub const EVENT_PRESENCE: &str = COLLAB_PRESENCE_EVENT;
pub const EVENT_CONNECTION: &str = COLLAB_CONNECTION_EVENT;
pub const EVENT_DOT_PROGRESS: &str = COLLAB_DOT_PROGRESS_EVENT;
pub const EVENT_DOT_BRIDGE_UPDATED: &str = COLLAB_DOT_BRIDGE_UPDATED_EVENT;

// ============================================================================
// DaemonRouter RPC Command Registration (11 collab_* commands)
// ============================================================================

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct GetRoomRequest {
    room_id: String,
    thread_id: Option<String>,
    limit: Option<usize>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct CreateInviteRequest {
    room_id: String,
    ttl_secs: Option<u64>,
    share_history: Option<bool>,
    relay_urls: Option<Vec<String>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct JoinRoomRequest {
    invite_uri: String,
    display_name: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RoomIdRequest {
    room_id: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct SendMessageRequest {
    room_id: String,
    thread_id: Option<String>,
    body_markdown: String,
    mentions: Vec<MentionTarget>,
    reply_to_event_id: Option<String>,
    sender_display_name: Option<String>,
    sender_role: Option<SenderRole>,
    sender_agent_id: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct MountAgentRequest {
    room_id: String,
    assistant_id: String,
    workspace_id: Option<String>,
    display_name: String,
    engine_type: Option<String>,
    role_tags: Vec<String>,
    access_tier: Option<RoomAccessTier>,
    offline_access_tier: Option<RoomAccessTier>,
    allow_project_memory_read: Option<bool>,
    role_preset: Option<String>,
    endpoint_slug: Option<String>,
    // Phase 2 extended mount fields.
    acp_client_id: Option<String>,
    capabilities: Vec<String>,
    self_owned_trusted: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct DeleteDotEndpointRequest {
    endpoint_slug: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ResetThreadHopsRequest {
    room_id: String,
    thread_key: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct UpdateAgentTierRequest {
    room_id: String,
    room_agent_id: String,
    access_tier: RoomAccessTier,
    offline_access_tier: Option<RoomAccessTier>,
    allow_project_memory_read: Option<bool>,
    // Phase 2 extended config fields (merged via `update_agent_config` semantics).
    display_name: Option<String>,
    role_tags: Option<Vec<String>>,
    role_preset: Option<String>,
    acp_client_id: Option<String>,
    capabilities: Option<Vec<String>>,
    self_owned_trusted: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct UpdatePlaybookRequest {
    room_id: String,
    repo_guide_paths: Vec<String>,
    shared_rules_markdown: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItemOpRpcRequest {
    room_id: String,
    action: ItemOpAction,
    #[serde(default)]
    item_id: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    assignee: Option<String>,
    #[serde(default)]
    note: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PublishArtifactRpcRequest {
    room_id: String,
    workspace_id: Option<String>,
    thread_id: Option<String>,
    summary: String,
    auto_commit: Option<bool>,
    push_branch: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct WorktreeStatusRpcRequest {
    room_id: String,
    workspace_id: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ArtifactDiffRpcRequest {
    room_id: String,
    workspace_id: Option<String>,
    commit_sha: Option<String>,
    branch: Option<String>,
    base_ref: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct CheckoutArtifactRpcRequest {
    room_id: String,
    workspace_id: Option<String>,
    branch: Option<String>,
    commit_sha: Option<String>,
    label: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct HandoffDispatchRpcRequest {
    room_id: String,
    autopilot_run_id: Option<String>,
    target_agent_id: String,
    objective: String,
    expected_action: Option<String>,
    done_criteria: Vec<String>,
    artifact_refs: Vec<String>,
    summary: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AutopilotControlRpcRequest {
    room_id: String,
    action: AutopilotAction,
    #[serde(default)]
    autopilot_run_id: Option<String>,
    #[serde(default)]
    max_handoff_hops: Option<u32>,
    #[serde(default)]
    goal: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ConnectRoomRequest {
    room_id: String,
    relay_url: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RemoveMemberRequest {
    room_id: String,
    target_device_id: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct UnmountAgentRequest {
    room_id: String,
    room_agent_id: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RenameRoomRequest {
    room_id: String,
    name: String,
    description: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct CancelMentionRequest {
    room_id: String,
    room_agent_id: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct CreateRoomRpcRequest {
    name: String,
    description: Option<String>,
    project_slug: Option<String>,
    relay_urls: Option<Vec<String>>,
    git_collab: Option<GitCollabMetadata>,
    owner_display_name: Option<String>,
}

fn parse_req<T: for<'de> Deserialize<'de>>(params: &Value) -> Result<T, String> {
    let inner = unwrap_request(params);
    serde_json::from_value(inner.clone()).map_err(|err| format!("Invalid request: {err}"))
}

fn to_val(v: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(v).map_err(|err| format!("Serialization failed: {err}"))
}

const ALL_COLLAB_COMMANDS: &[&str] = &[
    "collab_list_rooms",
    "collab_get_room",
    "collab_create_room",
    "collab_create_invite",
    "collab_join_room",
    "collab_leave_room",
    "collab_delete_room",
    "collab_rename_room",
    "collab_send_message",
    "collab_mount_agent",
    "collab_unmount_agent",
    "collab_update_agent_tier",
    "collab_cancel_mention",
    "collab_connect_room",
    "collab_remove_member",
    "collab_dot_bridge_status",
    "collab_dot_bridge_control",
    "collab_list_dot_endpoints",
    "collab_upsert_dot_endpoint",
    "collab_delete_dot_endpoint",
    "collab_reset_thread_hops",
    "collab_get_dot_prompt_templates",
    // Phase 2 (Lane 2/Lane 4 contract).
    "collab_update_playbook",
    "collab_item_op",
    "collab_publish_artifact",
    "collab_worktree_status",
    "collab_get_artifact_diff",
    "collab_checkout_artifact_worktree",
    "collab_handoff_dispatch",
    "collab_autopilot_control",
];

/// Register fail-closed error handlers if `CollabBridge::new` failed at startup (P2-06).
pub fn register_unavailable_collab_commands(router: &mut DaemonRouter, reason: String) {
    for &cmd in ALL_COLLAB_COMMANDS {
        let err_msg = format!("Collab Room unavailable: {reason}");
        router.register(cmd, move |_params, _events| {
            let msg = err_msg.clone();
            async move { Err(msg) }
        });
    }
}

/// Register the 11 `collab_*` commands on a [`DaemonRouter`].
pub fn register_collab_commands(router: &mut DaemonRouter, bridge: Arc<CollabBridge>) {
    {
        let b = Arc::clone(&bridge);
        router.register("collab_list_rooms", move |_params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                to_val(b.list_rooms()?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_get_room", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: GetRoomRequest = parse_req(&params)?;
                to_val(b.get_room(
                    &req.room_id,
                    req.thread_id.as_deref(),
                    req.limit.unwrap_or(200),
                )?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_create_room", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: CreateRoomRpcRequest = parse_req(&params)?;
                let res = b
                    .create_room(CreateRoomInput {
                        name: req.name,
                        description: req.description.unwrap_or_default(),
                        project_slug: req.project_slug,
                        relay_urls: req.relay_urls.unwrap_or_default(),
                        git_collab: req.git_collab,
                        owner_display_name: req.owner_display_name.unwrap_or_default(),
                    })
                    .await?;
                to_val(res)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_create_invite", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: CreateInviteRequest = parse_req(&params)?;
                to_val(b.create_invite(
                    &req.room_id,
                    req.ttl_secs.unwrap_or(24 * 3600),
                    req.share_history.unwrap_or(true),
                    req.relay_urls,
                )?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_join_room", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: JoinRoomRequest = parse_req(&params)?;
                to_val(b.join_room(&req.invite_uri, &req.display_name).await?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_leave_room", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                let req: RoomIdRequest = parse_req(&params)?;
                to_val(b.leave_room(&req.room_id).await?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_delete_room", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                let req: RoomIdRequest = parse_req(&params)?;
                b.delete_room(&req.room_id).await?;
                Ok(serde_json::json!({ "deleted": true, "roomId": req.room_id }))
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_rename_room", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: RenameRoomRequest = parse_req(&params)?;
                to_val(b.rename_room(&req.room_id, req.name, req.description).await?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_unmount_agent", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: UnmountAgentRequest = parse_req(&params)?;
                to_val(b.unmount_agent(&req.room_id, &req.room_agent_id).await?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_cancel_mention", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                let req: CancelMentionRequest = parse_req(&params)?;
                let cancelled = b
                    .cancel_mention(&req.room_id, req.room_agent_id.as_deref())
                    .await;
                Ok(serde_json::json!({ "cancelled": cancelled }))
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_send_message", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: SendMessageRequest = parse_req(&params)?;
                let sender_agent_id = req
                    .sender_agent_id
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let sender_role = match req.sender_role {
                    Some(SenderRole::System) => {
                        return Err("senderRole 'system' is reserved for internal engine events".to_string());
                    }
                    Some(SenderRole::Agent) => SenderRole::Agent,
                    Some(SenderRole::Human) => {
                        if sender_agent_id.is_some() {
                            SenderRole::Agent
                        } else {
                            SenderRole::Human
                        }
                    }
                    None => {
                        if sender_agent_id.is_some() {
                            SenderRole::Agent
                        } else {
                            SenderRole::Human
                        }
                    }
                };
                let item = b
                    .send_message(
                        &req.room_id,
                        PostMessageInput {
                            thread_id: req.thread_id,
                            body_markdown: req.body_markdown,
                            mentions: req.mentions,
                            reply_to_event_id: req.reply_to_event_id,
                            sender_role,
                            sender_agent_id,
                            sender_display_name: req.sender_display_name,
                        },
                    )
                    .await?;
                to_val(item)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_mount_agent", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: MountAgentRequest = parse_req(&params)?;
                let my_id = b.device_id();
                let short: String = my_id.chars().take(8).collect();
                let tier = req.access_tier.unwrap_or(RoomAccessTier::ReadOnly);
                // Conservative default: offline tier defaults to L0 Observe unless explicitly set (P1-13).
                let offline_tier = req.offline_access_tier.unwrap_or(RoomAccessTier::Observe);
                let agent = MountedAgentInfo {
                    room_agent_id: format!("{short}:{}", req.assistant_id),
                    principal_id: my_id,
                    assistant_id: req.assistant_id,
                    display_name: req.display_name,
                    engine_type: req.engine_type.unwrap_or_else(|| "standard".to_string()),
                    role_tags: req.role_tags,
                    access_tier: tier,
                    offline_access_tier: offline_tier,
                    status: AgentStatus::Idle,
                    priority: 100,
                    allow_project_memory_read: req.allow_project_memory_read.unwrap_or(false),
                    role_preset: req.role_preset,
                    endpoint_slug: req.endpoint_slug,
                    acp_client_id: req.acp_client_id,
                    capabilities: req.capabilities,
                    self_owned_trusted: req.self_owned_trusted,
                };
                let root=if let Some(id)=req.workspace_id {
                    let store=b.workspaces.read().unwrap_or_else(|e|e.into_inner()).clone().ok_or("workspace store unavailable")?;
                    let ws=store.find_workspace_any(&id).await.filter(|w|w.id==id && w.is_available && w.workspace_kind=="normal" && w.assistant_id.is_none() && !w.has_remote_identity()).ok_or("expected an authorized local workspace")?;
                    Some(PathBuf::from(ws.root_path))
                } else {None};
                to_val(b.mount_agent_extended(&req.room_id,agent,root).await?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_update_agent_tier", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: UpdateAgentTierRequest = parse_req(&params)?;
                let config = if req.display_name.is_none()
                    && req.role_tags.is_none()
                    && req.role_preset.is_none()
                    && req.acp_client_id.is_none()
                    && req.capabilities.is_none()
                    && req.self_owned_trusted.is_none()
                {
                    None
                } else {
                    Some(UpdateAgentConfigInput {
                        display_name: req.display_name.clone(),
                        role_tags: req.role_tags.clone(),
                        // `Some("")` clears the preset, `None` leaves it untouched.
                        role_preset: req.role_preset.clone().map(|p| {
                            let trimmed = p.trim().to_string();
                            if trimmed.is_empty() { None } else { Some(trimmed) }
                        }),
                        acp_client_id: req.acp_client_id.clone().map(|a| {
                            let trimmed = a.trim().to_string();
                            if trimmed.is_empty() { None } else { Some(trimmed) }
                        }),
                        capabilities: req.capabilities.clone(),
                        self_owned_trusted: req.self_owned_trusted,
                        allow_project_memory_read: None,
                    })
                };
                to_val(
                    b.update_agent_tier_extended(
                        &req.room_id,
                        &req.room_agent_id,
                        req.access_tier,
                        req.offline_access_tier,
                        req.allow_project_memory_read,
                        config,
                    )
                    .await?,
                )
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_connect_room", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                let req: ConnectRoomRequest = parse_req(&params)?;
                to_val(b.connect_room(&req.room_id, req.relay_url).await?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_remove_member", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: RemoveMemberRequest = parse_req(&params)?;
                to_val(b.remove_member(&req.room_id, &req.target_device_id).await?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_dot_bridge_status", move |_params, _events| {
            let b = Arc::clone(&b);
            async move { to_val(b.dot_bridge_status().await?) }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_dot_bridge_control", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: DotBridgeControlInput = parse_req(&params)?;
                to_val(b.dot_bridge_control(req).await?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_list_dot_endpoints", move |_params, _events| {
            let b = Arc::clone(&b);
            async move { to_val(b.list_dot_endpoints().await?) }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_upsert_dot_endpoint", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: UpsertDotEndpointInput = parse_req(&params)?;
                to_val(b.upsert_dot_endpoint(req).await?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_delete_dot_endpoint", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: DeleteDotEndpointRequest = parse_req(&params)?;
                to_val(b.delete_dot_endpoint(&req.endpoint_slug)?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_reset_thread_hops", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: ResetThreadHopsRequest = parse_req(&params)?;
                to_val(b.reset_thread_hops(&req.room_id, req.thread_key.as_deref())?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_get_dot_prompt_templates", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                let req: DotPromptTemplateQuery = parse_req(&params).unwrap_or_default();
                to_val(b.get_dot_prompt_templates(&req))
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_update_playbook", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: UpdatePlaybookRequest = parse_req(&params)?;
                to_val(
                    b.update_playbook(&req.room_id, req.repo_guide_paths, req.shared_rules_markdown)
                        .await?,
                )
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_item_op", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: ItemOpRpcRequest = parse_req(&params)?;
                to_val(
                    b.room_item_op(
                        &req.room_id,
                        req.action,
                        req.item_id,
                        req.title,
                        req.status,
                        req.assignee,
                        req.note,
                    )
                    .await?,
                )
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_publish_artifact", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: PublishArtifactRpcRequest = parse_req(&params)?;
                to_val(
                    b.publish_room_artifact(
                        &req.room_id,
                        req.workspace_id.as_deref(),
                        req.thread_id,
                        req.summary,
                        req.auto_commit.unwrap_or(true),
                        req.push_branch.unwrap_or(false),
                    )
                    .await?,
                )
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_worktree_status", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: WorktreeStatusRpcRequest = parse_req(&params)?;
                to_val(
                    b.room_worktree_status(&req.room_id, req.workspace_id.as_deref())
                        .await?,
                )
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_get_artifact_diff", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: ArtifactDiffRpcRequest = parse_req(&params)?;
                to_val(
                    b.room_artifact_diff(
                        &req.room_id,
                        req.workspace_id.as_deref(),
                        req.commit_sha.as_deref(),
                        req.branch.as_deref(),
                        req.base_ref.as_deref(),
                    )
                    .await?,
                )
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_checkout_artifact_worktree", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: CheckoutArtifactRpcRequest = parse_req(&params)?;
                to_val(
                    b.checkout_room_artifact_worktree_view(
                        &req.room_id,
                        req.workspace_id.as_deref(),
                        req.branch.as_deref(),
                        req.commit_sha.as_deref(),
                        req.label.as_deref(),
                    )
                    .await?,
                )
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_handoff_dispatch", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: HandoffDispatchRpcRequest = parse_req(&params)?;
                to_val(
                    b.dispatch_room_handoff(
                        &req.room_id,
                        req.autopilot_run_id,
                        req.target_agent_id,
                        req.objective,
                        req.expected_action,
                        req.done_criteria,
                        req.artifact_refs,
                        req.summary,
                    )
                    .await?,
                )
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_autopilot_control", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: AutopilotControlRpcRequest = parse_req(&params)?;
                to_val(
                    b.control_room_autopilot(
                        &req.room_id,
                        req.action,
                        req.autopilot_run_id,
                        req.max_handoff_hops,
                        req.goal,
                    )
                    .await?,
                )
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_invocation(workspace_root: PathBuf, playbook: RoomPlaybook, trusted: bool) -> CollabAgentInvocation {
        CollabAgentInvocation {
            room_id: "room_sec_01".to_string(),
            event_id: "ev_1".to_string(),
            thread_key: "main".to_string(),
            local_session_id: "sess_1".to_string(),
            reused_session: false,
            room_agent_id: "dev1:ast".to_string(),
            assistant_id: "ast".to_string(),
            engine_type: "standard".to_string(),
            role_preset: None,
            endpoint_slug: None,
            acp_client_id: None,
            online_agent_capabilities: Vec::new(),
            self_owned_trusted: trusted,
            playbook: Some(playbook),
            handoff: None,
            sender_device_id: "dev_peer".to_string(),
            sender_display_name: "Peer".to_string(),
            sender_role: SenderRole::Human,
            effective_tier: RoomAccessTier::ReadOnly,
            allowed_tools: Vec::new(),
            allow_project_memory_read: false,
            room_memory_dir: workspace_root.clone(),
            workspace_root,
            wrapped_peer_message: "hi".to_string(),
            raw_peer_message: "hi".to_string(),
        }
    }

    #[tokio::test]
    async fn build_prompt_prefix_blocks_sensitive_custom_and_symlink_escape_paths() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let ws = dir.path();
        tokio::fs::create_dir_all(ws.join("docs")).await.unwrap();
        tokio::fs::create_dir_all(ws.join("src")).await.unwrap();
        tokio::fs::create_dir_all(ws.join(".git")).await.unwrap();
        tokio::fs::write(ws.join("AGENTS.md"), "SAFE_AGENTS_GUIDE").await.unwrap();
        tokio::fs::write(ws.join("docs/guide.md"), "SAFE_DOCS_GUIDE").await.unwrap();
        tokio::fs::write(ws.join("custom.md"), "CUSTOM_MD_ONLY_TRUSTED").await.unwrap();
        tokio::fs::write(ws.join("src/secret.rs"), "SOURCE_SECRET_NO_INJECT").await.unwrap();
        tokio::fs::write(ws.join(".git/config"), "GIT_SECRET_NO_INJECT").await.unwrap();
        tokio::fs::write(ws.join(".netrc"), "NETRC_SECRET_NO_INJECT").await.unwrap();
        tokio::fs::write(outside.path().join("outside.md"), "OUTSIDE_ESCAPE_SECRET").await.unwrap();

        #[cfg(unix)]
        {
            let _ = std::os::unix::fs::symlink(
                outside.path().join("outside.md"),
                ws.join("docs/escape.md"),
            );
            let _ = std::os::unix::fs::symlink(
                ws.join(".git/config"),
                ws.join("docs/alias_git.md"),
            );
        }

        let playbook = RoomPlaybook {
            repo_guide_paths: vec![
                "AGENTS.md".into(),
                "docs/guide.md".into(),
                "custom.md".into(),
                "src/secret.rs".into(),
                ".git/config".into(),
                ".netrc".into(),
                "docs/escape.md".into(),
                "docs/alias_git.md".into(),
            ],
            shared_rules_markdown: "shared rule".into(),
        };

        let untrusted_prefix =
            DaemonKernelCollabInvoker::build_prompt_prefix(&sample_invocation(ws.to_path_buf(), playbook.clone(), false)).await;
        assert!(untrusted_prefix.contains("SAFE_AGENTS_GUIDE"));
        assert!(untrusted_prefix.contains("SAFE_DOCS_GUIDE"));
        assert!(!untrusted_prefix.contains("CUSTOM_MD_ONLY_TRUSTED"));
        assert!(!untrusted_prefix.contains("SOURCE_SECRET_NO_INJECT"));
        assert!(!untrusted_prefix.contains("GIT_SECRET_NO_INJECT"));
        assert!(!untrusted_prefix.contains("NETRC_SECRET_NO_INJECT"));
        assert!(!untrusted_prefix.contains("OUTSIDE_ESCAPE_SECRET"));

        let trusted_prefix =
            DaemonKernelCollabInvoker::build_prompt_prefix(&sample_invocation(ws.to_path_buf(), playbook, true)).await;
        assert!(trusted_prefix.contains("CUSTOM_MD_ONLY_TRUSTED"));
        assert!(!trusted_prefix.contains("SOURCE_SECRET_NO_INJECT"));
        assert!(!trusted_prefix.contains("GIT_SECRET_NO_INJECT"));
        assert!(!trusted_prefix.contains("NETRC_SECRET_NO_INJECT"));
        assert!(!trusted_prefix.contains("OUTSIDE_ESCAPE_SECRET"));
    }

    #[tokio::test]
    async fn room_artifact_diff_rejects_foreign_room_refs_and_option_injection() {
        let dir = tempfile::tempdir().unwrap();
        let repo_dir = tempfile::tempdir().unwrap();
        let repo_root = repo_dir.path().to_string_lossy().into_owned();
        crate::worktree_runtime::git_checked(&repo_root, &["init", "-b", "main"]).await.unwrap();
        crate::worktree_runtime::git_checked(&repo_root, &["config", "user.name", "test"]).await.unwrap();
        crate::worktree_runtime::git_checked(&repo_root, &["config", "user.email", "t@flint.local"]).await.unwrap();
        tokio::fs::write(repo_dir.path().join("README.md"), "base\n").await.unwrap();
        crate::worktree_runtime::git_checked(&repo_root, &["add", "-A"]).await.unwrap();
        crate::worktree_runtime::git_checked(&repo_root, &["commit", "-m", "init"]).await.unwrap();

        let bridge = Arc::new(CollabBridge::new(dir.path()).unwrap());
        let ws_store = Arc::new(WorkspaceStore::new(dir.path().join("workspaces.json")));
        let ws = ws_store.open_path(&repo_root).await.unwrap();
        *bridge.workspaces.write().unwrap() = Some(ws_store);

        let room_a = bridge
            .create_room(CreateRoomInput {
                name: "RoomA".into(),
                description: String::new(),
                project_slug: None,
                relay_urls: vec![],
                git_collab: None,
                owner_display_name: "Alice".into(),
            })
            .await
            .unwrap();
        let room_b = bridge
            .create_room(CreateRoomInput {
                name: "RoomB".into(),
                description: String::new(),
                project_slug: None,
                relay_urls: vec![],
                git_collab: None,
                owner_display_name: "Alice".into(),
            })
            .await
            .unwrap();

        // Create and publish an artifact strictly inside Room A.
        let wt_a = ensure_room_worktree(&repo_root, &room_a.room_id, "builder", None)
            .await
            .unwrap();
        tokio::fs::write(Path::new(&wt_a.worktree_path).join("a.txt"), "room a secret\n")
            .await
            .unwrap();
        let art_a = bridge
            .publish_room_artifact(&room_a.room_id, Some(&ws.id), None, "a delivery".into(), true, false)
            .await
            .unwrap();

        // Room A can diff its own artifact.
        let ok_diff = bridge
            .room_artifact_diff(
                &room_a.room_id,
                Some(&ws.id),
                art_a.commit_sha.as_deref(),
                art_a.branch.as_deref(),
                Some("main"),
            )
            .await
            .unwrap();
        assert!(ok_diff.files.iter().any(|f| f == "a.txt"));

        // Room B CANNOT diff Room A's commit or branch.
        let err_sha = bridge
            .room_artifact_diff(
                &room_b.room_id,
                Some(&ws.id),
                art_a.commit_sha.as_deref(),
                None,
                Some("main"),
            )
            .await
            .unwrap_err();
        assert!(err_sha.contains("does not belong to collab room"), "{err_sha}");

        let err_br = bridge
            .room_artifact_diff(
                &room_b.room_id,
                Some(&ws.id),
                None,
                art_a.branch.as_deref(),
                Some("main"),
            )
            .await
            .unwrap_err();
        assert!(err_br.contains("does not belong to collab room"), "{err_br}");

        // Option-like refs and local directory paths are rejected.
        assert!(bridge
            .room_artifact_diff(&room_a.room_id, Some(&ws.id), None, Some("--help"), None)
            .await
            .is_err());
        assert!(bridge
            .room_artifact_diff(&room_a.room_id, Some(&ws.id), Some(&repo_root), None, None)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn collab_send_message_preserves_agent_role_and_blocks_system_spoofing() {
        let dir = tempfile::tempdir().unwrap();
        let bridge = Arc::new(CollabBridge::new(dir.path()).unwrap());
        let room = bridge
            .create_room(CreateRoomInput {
                name: "RoleCheck".into(),
                description: String::new(),
                project_slug: None,
                relay_urls: vec![],
                git_collab: None,
                owner_display_name: "Alice".into(),
            })
            .await
            .unwrap();

        let mut router = DaemonRouter::new();
        register_collab_commands(&mut router, Arc::clone(&bridge));
        let events = DaemonEventBus::new(16);

        // Start Autopilot so we can confirm an Agent post does NOT trigger human preemption.
        let started = router
            .dispatch(
                "collab_autopilot_control",
                serde_json::json!({
                    "request": {
                        "roomId": room.room_id,
                        "action": "start",
                        "autopilotRunId": "ap_role",
                        "goal": "verify role"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(started.error.is_none(), "start failed: {:?}", started.error);

        let sent_frame = router
            .dispatch(
                "collab_send_message",
                serde_json::json!({
                    "request": {
                        "roomId": room.room_id,
                        "bodyMarkdown": "from mcp agent",
                        "senderRole": "agent",
                        "senderAgentId": "dev1:ast-mcp"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(sent_frame.error.is_none(), "send failed: {:?}", sent_frame.error);
        let sent = sent_frame.result.expect("send result");
        assert_eq!(sent["payload"]["data"]["senderRole"], "agent");
        assert_eq!(sent["payload"]["data"]["senderAgentId"], "dev1:ast-mcp");

        let detail = bridge.get_room(&room.room_id, None, 20).unwrap();
        assert_eq!(
            detail.detail.autopilot.unwrap().status,
            flint_collab_room::autopilot::AutopilotRunStatus::Running,
            "agent message must not trigger human preemption"
        );

        // Spoofing senderRole='system' is rejected.
        let spoof = router
            .dispatch(
                "collab_send_message",
                serde_json::json!({
                    "request": {
                        "roomId": room.room_id,
                        "bodyMarkdown": "fake sys",
                        "senderRole": "system"
                    }
                }),
                events,
            )
            .await;
        assert!(spoof.error.is_some());
    }
}

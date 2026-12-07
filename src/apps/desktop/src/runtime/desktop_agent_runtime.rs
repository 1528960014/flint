//! Desktop-owned `AgentRuntime` assembly backed by `DesktopKernelManager` and
//! zero-`openbitfun-core/agent-runtime` persistence/permission primitives.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use dashmap::DashMap;
use openbitfun_agent_runtime::permission::PermissionRequestManager;
use openbitfun_agent_runtime::sdk::{
    AgentDialogSteerRequest, AgentDialogTurnPort, AgentDialogTurnRecoveryOutcome,
    AgentDialogTurnRecoveryRequest, AgentDialogTurnRequest, AgentLocalCommandTurnPort,
    AgentLocalCommandTurnRecordRequest, AgentLocalCommandTurnRecordResult, AgentRuntime,
    AgentRuntimeBuilder, AgentSessionArchiveRequest, AgentSessionArchiveStateRequest,
    AgentSessionCreateRequest, AgentSessionCreateResult, AgentSessionDeleteRequest,
    AgentSessionForkAtTurnRequest, AgentSessionForkPort, AgentSessionForkRequest,
    AgentSessionForkResult, AgentSessionLifecycleStatus, AgentSessionLineageCancellationRequest,
    AgentSessionLineageEntry, AgentSessionLineageInspection, AgentSessionLineagePort,
    AgentSessionLineageRequest, AgentSessionLineageSnapshot,
    AgentSessionLineageTranscriptRequest, AgentSessionListRequest, AgentSessionManagementPort,
    AgentSessionModePort, AgentSessionModeUpdateRequest, AgentSessionModelPort,
    AgentSessionModelSelectionUpdateRequest, AgentSessionRenameRequest, AgentSessionRevertPort,
    AgentSessionRevertRequest, AgentSessionRevertResult, AgentSessionRollbackToTurnOutcome,
    AgentSessionRollbackToTurnRequest, AgentSessionSummary, AgentSessionUsagePort,
    AgentSessionUsageRequest, AgentSessionWorkspaceBinding, AgentSessionWorkspaceRequest,
    AgentSubmissionPort, AgentSubmissionRequest, AgentSubmissionResult,
    AgentTurnCancellationPort, AgentTurnCancellationRequest, AgentTurnCancellationResult,
    AgentTurnInterruptionRequest, AgentTurnInterruptionResult, DialogSteerOutcome,
    DialogSubmissionPolicy, DialogSubmitOutcome, PortError, PortErrorKind, PortResult,
    SessionEventJournal,
};
use openbitfun_core::infrastructure::PathManager;
use openbitfun_core::service::session::{
    apply_session_title_metadata, build_branched_session_metadata, build_session_lineage_snapshot,
    collect_hidden_subagent_cascade, format_branch_session_name,
    normalized_session_relationship, refresh_session_metadata_from_turns,
    resolve_branch_session_lineage, BranchSessionMetadataFacts, CoreSessionStorePort,
    DialogTurnData, DialogTurnKind, SessionBranchBoundary, SessionMetadata, SessionMetadataStore,
    SessionStatus, SessionStorageLayout, StoredDialogTurnFile, TurnStatus, UserMessageData,
};
use openbitfun_core::service::session_usage::SessionUsageReport;
use openbitfun_core::service::token_usage::TokenUsageService;
use openbitfun_core::service::workspace::{WorkspaceInfo, WorkspaceKind, WorkspaceService};
use openbitfun_core::service::workspace_binding::WorkspaceBinding;
use openbitfun_runtime_ports::{
    AgentSessionComposerUpdate, ClockPort, DialogQueueAction, DialogQueueItem, DialogQueueRequest,
    DialogQueueSnapshot, DialogQueueStatus, DialogTriggerSource, PermissionAuditStorePort,
    PermissionGrantStorePort, PermissionReplyStorePort, RuntimeServiceCapability,
    RuntimeServicePort, SessionStorePort, SessionTranscript,
};
use openbitfun_services_core::json_store::JsonFileStore;
use openbitfun_services_core::permission_store::ProjectPermissionSqliteStore;

use crate::kernel_host::{
    DesktopKernelManager, OpenKernelSessionRequest, SessionEngineRouter, TurnStartMetadata,
};

static DESKTOP_APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();
static DESKTOP_PERMISSION_REQUEST_MANAGER: OnceLock<Arc<PermissionRequestManager>> =
    OnceLock::new();

pub(crate) fn install_desktop_app_handle(app_handle: tauri::AppHandle) {
    let _ = DESKTOP_APP_HANDLE.set(app_handle);
}

pub(crate) fn get_desktop_app_handle() -> Option<tauri::AppHandle> {
    DESKTOP_APP_HANDLE.get().cloned()
}

struct DesktopSystemClock;

impl RuntimeServicePort for DesktopSystemClock {
    fn capability(&self) -> RuntimeServiceCapability {
        RuntimeServiceCapability::Clock
    }
}

impl ClockPort for DesktopSystemClock {
    fn now_unix_millis(&self) -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }
}

pub(crate) fn desktop_permission_request_manager() -> Result<Arc<PermissionRequestManager>, String> {
    if let Some(manager) = DESKTOP_PERMISSION_REQUEST_MANAGER.get() {
        return Ok(manager.clone());
    }
    let path_manager = PathManager::new()
        .map_err(|error| format!("Failed to initialize permission path manager: {error}"))?;
    let store = Arc::new(ProjectPermissionSqliteStore::new(
        path_manager.user_data_dir().join("permissions"),
    ));
    let audit_store: Arc<dyn PermissionAuditStorePort> = store.clone();
    let reply_store: Arc<dyn PermissionReplyStorePort> = store.clone();
    let grant_store: Arc<dyn PermissionGrantStorePort> = store;
    let manager = Arc::new(
        PermissionRequestManager::new(audit_store, reply_store, Arc::new(DesktopSystemClock))
            .with_grant_store(grant_store),
    );
    let _ = DESKTOP_PERMISSION_REQUEST_MANAGER.set(manager);
    DESKTOP_PERMISSION_REQUEST_MANAGER
        .get()
        .cloned()
        .ok_or_else(|| "Failed to initialize desktop permission request manager".to_string())
}

fn now_millis_u64() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn backend_err(message: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::Backend, message.into())
}

fn not_found_err(message: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::NotFound, message.into())
}

fn validation_err(message: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidRequest, message.into())
}

pub(crate) struct DesktopAgentRuntimePorts {
    kernel_manager: Arc<DesktopKernelManager>,
    workspace_service: Arc<WorkspaceService>,
    _token_usage_service: Arc<TokenUsageService>,
    session_locks: Arc<DashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    queue_epoch: String,
    queue_receipts: Arc<DashMap<(String, String), DialogQueueItem>>,
}

fn non_empty_trimmed(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn resolved_remote_ssh_host(
    is_remote: bool,
    binding_host: Option<&str>,
    workspace_host: Option<&str>,
    metadata_host: Option<&str>,
) -> Option<String> {
    if !is_remote {
        return None;
    }
    non_empty_trimmed(binding_host)
        .or_else(|| non_empty_trimmed(workspace_host))
        .or_else(|| {
            non_empty_trimmed(metadata_host).filter(|host| {
                !host.eq_ignore_ascii_case("_unresolved")
                    && !host.eq_ignore_ascii_case(
                        openbitfun_services_core::workspace_identity::LOCAL_WORKSPACE_SSH_HOST,
                    )
            })
        })
}

fn build_agent_session_workspace_binding(
    workspace: &WorkspaceInfo,
    binding: Option<&WorkspaceBinding>,
    meta: SessionMetadata,
) -> AgentSessionWorkspaceBinding {
    let is_remote = binding
        .map(WorkspaceBinding::is_remote)
        .unwrap_or(workspace.workspace_kind == WorkspaceKind::Remote);
    let workspace_kind = Some(
        binding
            .map(|b| b.session_identity.workspace_kind.clone())
            .unwrap_or_else(|| workspace.workspace_kind.clone()),
    );
    let project_workspace_id = binding
        .and_then(|b| b.project_workspace_id.clone())
        .or_else(|| workspace.project_workspace_id().ok().map(str::to_owned))
        .or(meta.project_workspace_id);
    let workspace_path = binding
        .map(WorkspaceBinding::root_path_string)
        .unwrap_or_else(|| workspace.root_path.to_string_lossy().into_owned());
    let project_workspace_path = binding
        .map(WorkspaceBinding::project_root_path_string)
        .or(meta.project_workspace_path);
    let remote_connection_id = if is_remote {
        non_empty_trimmed(
            binding
                .and_then(WorkspaceBinding::connection_id)
                .or_else(|| workspace.remote_ssh_connection_id()),
        )
    } else {
        None
    };
    let workspace_ssh_host = workspace.metadata.get("sshHost").and_then(|v| v.as_str());
    let remote_ssh_host = resolved_remote_ssh_host(
        is_remote,
        binding.map(|b| b.session_identity.hostname.as_str()),
        workspace_ssh_host,
        meta.workspace_hostname.as_deref(),
    );
    AgentSessionWorkspaceBinding {
        workspace_kind,
        project_workspace_id,
        workspace_id: Some(workspace.id.clone()),
        workspace_path,
        project_workspace_path,
        execution_target: meta.execution_target,
        remote_connection_id,
        remote_ssh_host,
    }
}

fn lineage_remote_fields(
    workspace: &WorkspaceInfo,
    request_connection_id: Option<&str>,
    request_ssh_host: Option<&str>,
    metadata_hostname: Option<&str>,
) -> (Option<String>, Option<String>) {
    let is_remote = workspace.workspace_kind == WorkspaceKind::Remote;
    if !is_remote {
        return (None, None);
    }
    let remote_connection_id = non_empty_trimmed(workspace.remote_ssh_connection_id())
        .or_else(|| non_empty_trimmed(request_connection_id));
    let workspace_ssh_host = workspace.metadata.get("sshHost").and_then(|v| v.as_str());
    let remote_ssh_host = resolved_remote_ssh_host(
        true,
        workspace_ssh_host,
        request_ssh_host,
        metadata_hostname,
    );
    (remote_connection_id, remote_ssh_host)
}

impl DesktopAgentRuntimePorts {
    fn lock_for_session(&self, session_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.session_locks
            .entry(session_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .value()
            .clone()
    }

    async fn resolve_workspace_storage_path(&self, workspace: &WorkspaceInfo) -> Option<PathBuf> {
        if let Ok(storage) = CoreSessionStorePort::default()
            .resolve_workspace_storage(&workspace.id)
            .await
        {
            return Some(storage.effective_storage_path);
        }
        let runtime = self.workspace_service.runtime_service();
        match workspace.workspace_kind {
            WorkspaceKind::Normal | WorkspaceKind::Assistant => {
                let project_root = match workspace.project_workspace_id() {
                    Ok(project_id) if project_id != workspace.id => self
                        .workspace_service
                        .require_workspace(project_id)
                        .await
                        .map(|project| project.root_path)
                        .unwrap_or_else(|_| workspace.root_path.clone()),
                    _ => workspace.root_path.clone(),
                };
                Some(runtime.context_for_local_workspace(&project_root).sessions_dir)
            }
            WorkspaceKind::Remote => {
                let connection_id = workspace.remote_ssh_connection_id()?;
                let host = workspace
                    .metadata
                    .get("sshHost")
                    .and_then(|value| value.as_str())
                    .map(str::trim)
                    .filter(|host| !host.is_empty())?;
                let root = workspace.root_path.to_string_lossy();
                let identity_host =
                    openbitfun_services_core::workspace_identity::ssh_workspace_identity_host(
                        host,
                        Some(connection_id),
                        &root,
                    );
                Some(
                    runtime
                        .context_for_remote_workspace(&identity_host, &root)
                        .sessions_dir,
                )
            }
        }
    }

    async fn resolve_workspace_and_storage(
        &self,
        workspace_id: Option<&str>,
        workspace_path: &str,
        remote_connection_id: Option<&str>,
        remote_ssh_host: Option<&str>,
    ) -> PortResult<(WorkspaceInfo, PathBuf)> {
        let workspace = if let Some(id) = workspace_id.map(str::trim).filter(|s| !s.is_empty()) {
            self.workspace_service
                .require_workspace(id)
                .await
                .map_err(|error| backend_err(error.to_string()))?
        } else {
            self.workspace_service
                .resolve_legacy_workspace_reference(
                    None,
                    workspace_path,
                    remote_connection_id,
                    remote_ssh_host,
                )
                .await
                .map_err(|error| backend_err(error.to_string()))?
                .ok_or_else(|| validation_err("Workspace ID is unavailable"))?
        };
        let storage_path = self
            .resolve_workspace_storage_path(&workspace)
            .await
            .ok_or_else(|| backend_err(format!("Failed to resolve storage for workspace {}", workspace.id)))?;
        Ok((workspace, storage_path))
    }

    async fn resolve_storage_dir(
        &self,
        workspace_id: Option<&str>,
        workspace_path: &str,
        remote_connection_id: Option<&str>,
        remote_ssh_host: Option<&str>,
    ) -> PortResult<(String, String, PathBuf)> {
        let (workspace, storage_path) = self
            .resolve_workspace_and_storage(
                workspace_id,
                workspace_path,
                remote_connection_id,
                remote_ssh_host,
            )
            .await?;
        Ok((
            workspace.id,
            workspace.root_path.to_string_lossy().into_owned(),
            storage_path,
        ))
    }

    async fn find_session_storage_with_workspace(
        &self,
        session_id: &str,
    ) -> Option<(WorkspaceInfo, PathBuf, SessionMetadata)> {
        let workspaces = self.workspace_service.list_workspace_infos().await;
        for ws in workspaces {
            let Some(storage_path) = self.resolve_workspace_storage_path(&ws).await else {
                continue;
            };
            let store = SessionMetadataStore::new(&storage_path);
            if let Ok(Some(metadata)) = store.load_metadata(session_id).await {
                let owner_ws = if let Some(meta_ws_id) = metadata
                    .workspace_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|id| !id.is_empty() && *id != ws.id)
                {
                    match self.workspace_service.require_workspace(meta_ws_id).await {
                        Ok(owner)
                            if self
                                .resolve_workspace_storage_path(&owner)
                                .await
                                .as_deref()
                                == Some(storage_path.as_path()) =>
                        {
                            owner
                        }
                        _ => ws,
                    }
                } else {
                    ws
                };
                return Some((owner_ws, storage_path, metadata));
            }
        }
        None
    }

    async fn find_session_storage(
        &self,
        session_id: &str,
    ) -> Option<(String, String, PathBuf, SessionMetadata)> {
        let (ws, storage_path, metadata) = self.find_session_storage_with_workspace(session_id).await?;
        Some((
            ws.id,
            ws.root_path.to_string_lossy().into_owned(),
            storage_path,
            metadata,
        ))
    }

    async fn load_turns(storage_path: &Path, session_id: &str) -> PortResult<Vec<DialogTurnData>> {
        let layout = SessionStorageLayout::new(storage_path);
        let paths = layout
            .list_indexed_turn_paths(session_id)
            .await
            .map_err(|error| backend_err(error.to_string()))?;
        let mut turns = Vec::with_capacity(paths.len());
        for (_, path) in paths {
            if let Some(stored) = JsonFileStore
                .read_optional::<StoredDialogTurnFile>(&path)
                .await
                .map_err(|error| backend_err(error.to_string()))?
            {
                turns.push(stored.turn);
            }
        }
        turns.sort_by_key(|turn| turn.turn_index);
        Ok(turns)
    }

    async fn persist_state_json_patch(
        storage_path: &Path,
        session_id: &str,
        patch: impl FnOnce(&mut serde_json::Map<String, serde_json::Value>),
    ) -> PortResult<()> {
        let layout = SessionStorageLayout::new(storage_path);
        let state_path = layout.state_path(session_id);
        let mut value = JsonFileStore
            .read_optional::<serde_json::Value>(&state_path)
            .await
            .map_err(|error| backend_err(error.to_string()))?
            .unwrap_or_else(|| serde_json::json!({}));
        if let Some(obj) = value.as_object_mut() {
            patch(obj);
        }
        JsonFileStore
            .write_atomic(&state_path, &value)
            .await
            .map_err(|error| backend_err(error.to_string()))
    }
}

#[async_trait]
impl AgentSubmissionPort for DesktopAgentRuntimePorts {
    async fn create_session(
        &self,
        request: AgentSessionCreateRequest,
    ) -> PortResult<AgentSessionCreateResult> {
        let session_id = uuid::Uuid::new_v4().to_string();
        self.create_session_with_id(session_id, request).await
    }

    async fn create_session_with_id(
        &self,
        session_id: String,
        request: AgentSessionCreateRequest,
    ) -> PortResult<AgentSessionCreateResult> {
        let (workspace_id, workspace_path, storage_path) = self
            .resolve_storage_dir(
                request.workspace_id.as_deref(),
                request.workspace_path.as_deref().unwrap_or_default(),
                request.remote_connection_id.as_deref(),
                request.remote_ssh_host.as_deref(),
            )
            .await?;

        let agent_type = if request.agent_type.trim().is_empty() {
            "Standard".to_string()
        } else {
            request.agent_type.clone()
        };
        let model_name = request
            .model_id
            .clone()
            .unwrap_or_else(|| "primary".to_string());
        let mut metadata = SessionMetadata::new(
            session_id.clone(),
            request.session_name.clone(),
            agent_type.clone(),
            model_name,
        );
        metadata.workspace_id = Some(workspace_id.clone());
        metadata.workspace_path = Some(workspace_path.clone());
        metadata.workspace_hostname = request.remote_ssh_host.clone();
        metadata.last_active_at = now_millis_u64();

        SessionMetadataStore::new(&storage_path)
            .save_metadata(&metadata)
            .await
            .map_err(|error| backend_err(error.to_string()))?;

        let mut result =
            AgentSessionCreateResult::new(session_id, request.session_name, agent_type);
        result.model_id = request.model_id;
        result.workspace_id = Some(workspace_id);
        result.workspace_path = Some(workspace_path);
        Ok(result)
    }

    async fn submit_message(
        &self,
        request: AgentSubmissionRequest,
    ) -> PortResult<AgentSubmissionResult> {
        let session_id = request.session_id.clone();
        let turn_id = request
            .turn_id
            .clone()
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let found = self.find_session_storage(&session_id).await;
        let (workspace_id, workspace_path, agent_type) = match found {
            Some((ws_id, ws_path, _, meta)) => (Some(ws_id), Some(ws_path), meta.agent_type),
            None => (None, None, "Standard".to_string()),
        };
        let _ = self
            .submit_dialog_turn(AgentDialogTurnRequest {
                session_id,
                message: request.message.clone(),
                output_schema: None,
                original_message: Some(request.message),
                turn_id: Some(turn_id.clone()),
                execution: Default::default(),
                agent_type,
                workspace_path,
                workspace_id,
                remote_connection_id: None,
                remote_ssh_host: None,
                policy: DialogSubmissionPolicy::for_source(
                    request.source.unwrap_or(DialogTriggerSource::DesktopUi),
                ),
                reply_route: None,
                prepended_reminders: Vec::new(),
                attachments: request.attachments,
                metadata: request.metadata,
            })
            .await?;
        Ok(AgentSubmissionResult {
            turn_id,
            accepted: true,
        })
    }

    async fn resolve_session_agent_type(&self, session_id: &str) -> PortResult<Option<String>> {
        Ok(self
            .find_session_storage(session_id)
            .await
            .map(|(_, _, _, meta)| meta.agent_type))
    }
}

#[async_trait]
impl AgentDialogTurnPort for DesktopAgentRuntimePorts {
    async fn manage_dialog_queue(
        &self,
        request: DialogQueueRequest,
    ) -> PortResult<DialogQueueSnapshot> {
        let session_id = request.session_id.clone();
        let active_turn_id = self.kernel_manager.active_turn_id(&session_id);
        let build_snapshot = |receipt: Option<DialogQueueItem>| {
            let items: Vec<DialogQueueItem> = self
                .queue_receipts
                .iter()
                .filter(|entry| entry.key().0 == session_id && entry.value().status.is_pending())
                .map(|entry| entry.value().clone())
                .collect();
            let used = items.len();
            DialogQueueSnapshot {
                session_id: session_id.clone(),
                queue_epoch: self.queue_epoch.clone(),
                revision: 0,
                active_turn_id: active_turn_id.clone(),
                items,
                supports_reorder: Some(false),
                capacity: 32,
                used,
                receipt,
            }
        };

        match request.action {
            DialogQueueAction::List => Ok(build_snapshot(None)),
            DialogQueueAction::Get { turn_id } => {
                let receipt = self
                    .queue_receipts
                    .get(&(session_id.clone(), turn_id))
                    .map(|entry| entry.value().clone());
                Ok(build_snapshot(receipt))
            }
            DialogQueueAction::Submit { message } => {
                let turn_id = message.turn_id.clone();
                let display_content = message
                    .display_content
                    .clone()
                    .unwrap_or_else(|| message.content.clone());
                let origin = message
                    .metadata
                    .get("origin")
                    .and_then(|v| v.as_str())
                    .map(str::to_owned);
                let outcome = self
                    .submit_dialog_turn(AgentDialogTurnRequest {
                        session_id: session_id.clone(),
                        message: message.content.clone(),
                        output_schema: None,
                        original_message: Some(display_content.clone()),
                        turn_id: Some(turn_id.clone()),
                        execution: Default::default(),
                        agent_type: message.agent_type.clone(),
                        workspace_path: None,
                        workspace_id: None,
                        remote_connection_id: None,
                        remote_ssh_host: None,
                        policy: DialogSubmissionPolicy::for_source(DialogTriggerSource::DesktopUi),
                        reply_route: None,
                        prepended_reminders: Vec::new(),
                        attachments: message.attachments.clone(),
                        metadata: message.metadata.clone(),
                    })
                    .await?;
                let status = match outcome {
                    DialogSubmitOutcome::Started { .. } => DialogQueueStatus::Started,
                    DialogSubmitOutcome::Queued { .. } => DialogQueueStatus::Queued,
                };
                let receipt = DialogQueueItem {
                    turn_id: turn_id.clone(),
                    display_content,
                    preview_truncated: false,
                    attachment_count: message.attachments.len(),
                    agent_type: message.agent_type,
                    created_at_ms: now_millis_u64(),
                    status,
                    reason: None,
                    target_turn_id: None,
                    steering_id: None,
                    origin,
                    steering_display: None,
                };
                self.queue_receipts
                    .insert((session_id.clone(), turn_id), receipt.clone());
                Ok(build_snapshot(Some(receipt)))
            }
            DialogQueueAction::Cancel { turn_id, .. } => {
                let receipt = self
                    .queue_receipts
                    .get_mut(&(session_id.clone(), turn_id))
                    .map(|mut entry| {
                        entry.status = DialogQueueStatus::Cancelled;
                        entry.clone()
                    });
                Ok(build_snapshot(receipt))
            }
            DialogQueueAction::Promote {
                turn_id,
                interrupt_active,
                ..
            } => {
                if interrupt_active && self.kernel_manager.has_session(&session_id) {
                    let _ = self.kernel_manager.cancel_turn(&session_id);
                }
                let receipt = self
                    .queue_receipts
                    .get(&(session_id.clone(), turn_id))
                    .map(|entry| entry.value().clone());
                Ok(build_snapshot(receipt))
            }
            DialogQueueAction::Reorder { .. } => Err(validation_err(
                "Dialog queue reordering is not supported on flint-kernel sessions",
            )),
        }
    }

    async fn submit_dialog_turn(
        &self,
        request: AgentDialogTurnRequest,
    ) -> PortResult<DialogSubmitOutcome> {
        let session_id = request.session_id.clone();
        let turn_id = request
            .turn_id
            .clone()
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

        let found = self.find_session_storage_with_workspace(&session_id).await;
        let workspace_path = match request
            .workspace_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(path) => path.to_string(),
            None => found
                .as_ref()
                .map(|(ws, _, _)| ws.root_path.to_string_lossy().into_owned())
                .ok_or_else(|| {
                    validation_err(format!("Workspace path unavailable for session {session_id}"))
                })?,
        };
        let resolved_workspace_id = request
            .workspace_id
            .clone()
            .or_else(|| found.as_ref().map(|(ws, _, _)| ws.id.clone()));
        let is_assistant_workspace = found
            .as_ref()
            .map(|(ws, _, _)| ws.workspace_kind == WorkspaceKind::Assistant);
        let assistant_id = found.as_ref().and_then(|(ws, _, _)| {
            if ws.workspace_kind == WorkspaceKind::Assistant {
                ws.assistant_id.clone().or_else(|| Some(ws.id.clone()))
            } else {
                None
            }
        });
        let model_id = found
            .as_ref()
            .map(|(_, _, meta)| meta.model_name.trim())
            .filter(|m| !m.is_empty() && *m != "primary")
            .map(str::to_owned);
        let legacy_session_dir = found
            .as_ref()
            .map(|(_, storage_path, _)| storage_path.join(&session_id).to_string_lossy().into_owned());

        let app_handle = get_desktop_app_handle()
            .ok_or_else(|| backend_err("Desktop app handle is not initialized"))?;

        let preset_id = SessionEngineRouter::map_agent_type_to_preset(&request.agent_type)
            .unwrap_or_else(|| "standard".to_string());

        let _ = self
            .kernel_manager
            .open_session(
                OpenKernelSessionRequest {
                    session_id: session_id.clone(),
                    workspace_path: workspace_path.clone(),
                    workspace_id: resolved_workspace_id.clone(),
                    remote_connection_id: request.remote_connection_id.clone(),
                    preset_id: Some(preset_id),
                    model_id,
                    permission_policy: None,
                    assistant_id,
                    is_assistant_workspace,
                    inject_chief_context: None,
                    legacy_session_dir,
                },
                app_handle,
                None,
                None,
            )
            .await
            .map_err(backend_err)?;

        let mut prompt = String::new();
        for reminder in &request.prepended_reminders {
            if !reminder.text.trim().is_empty() {
                prompt.push_str(&reminder.text);
                prompt.push_str("\n\n");
            }
        }
        prompt.push_str(&request.message);

        if self.kernel_manager.is_session_busy(&session_id) {
            let _ = self
                .kernel_manager
                .queue_follow_up(&session_id, prompt, Vec::new())
                .map_err(backend_err)?;
            Ok(DialogSubmitOutcome::Queued {
                session_id,
                turn_id,
            })
        } else {
            self.kernel_manager.prepare_turn_context_with_turn_id(
                &session_id,
                TurnStartMetadata {
                    user_input: request.message.clone(),
                    original_user_input: request.original_message.clone(),
                    user_message_metadata: (!request.metadata.is_empty())
                        .then(|| serde_json::Value::Object(request.metadata.clone())),
                    workspace_path: Some(workspace_path),
                    workspace_id: resolved_workspace_id,
                    remote_connection_id: request.remote_connection_id.clone(),
                },
                Some(turn_id.clone()),
            );
            self.kernel_manager
                .submit_turn(&session_id, prompt, Vec::new())
                .map_err(backend_err)?;
            Ok(DialogSubmitOutcome::Started {
                session_id,
                turn_id,
            })
        }
    }

    async fn steer_dialog_turn(
        &self,
        request: AgentDialogSteerRequest,
    ) -> PortResult<DialogSteerOutcome> {
        let steering_id = self
            .kernel_manager
            .steer_turn(&request.session_id, request.content, Vec::new())
            .map_err(backend_err)?;
        let turn_id = if request.turn_id.trim().is_empty() {
            self.kernel_manager
                .active_turn_id(&request.session_id)
                .unwrap_or_default()
        } else {
            request.turn_id
        };
        Ok(DialogSteerOutcome::Buffered {
            session_id: request.session_id,
            turn_id,
            steering_id,
        })
    }

    async fn recover_interrupted_turn(
        &self,
        _request: AgentDialogTurnRecoveryRequest,
    ) -> PortResult<AgentDialogTurnRecoveryOutcome> {
        Err(PortError::new(
            PortErrorKind::NotAvailable,
            "recoverable interruption is not supported on flint-kernel sessions",
        ))
    }
}

#[async_trait]
impl AgentTurnCancellationPort for DesktopAgentRuntimePorts {
    async fn cancel_turn(
        &self,
        request: AgentTurnCancellationRequest,
    ) -> PortResult<AgentTurnCancellationResult> {
        let requested = if self.kernel_manager.has_session(&request.session_id) {
            self.kernel_manager
                .cancel_turn(&request.session_id)
                .map_err(backend_err)?;
            true
        } else {
            false
        };
        Ok(AgentTurnCancellationResult {
            session_id: request.session_id,
            turn_id: request.turn_id,
            requested,
        })
    }

    async fn interrupt_turn(
        &self,
        request: AgentTurnInterruptionRequest,
    ) -> PortResult<AgentTurnInterruptionResult> {
        let requested = if self.kernel_manager.has_session(&request.session_id) {
            self.kernel_manager
                .cancel_turn(&request.session_id)
                .map_err(backend_err)?;
            true
        } else {
            false
        };
        Ok(AgentTurnInterruptionResult {
            session_id: request.session_id,
            turn_id: request.turn_id,
            requested,
        })
    }
}

#[async_trait]
impl AgentSessionManagementPort for DesktopAgentRuntimePorts {
    async fn list_sessions(
        &self,
        request: AgentSessionListRequest,
    ) -> PortResult<Vec<AgentSessionSummary>> {
        let (_, _, storage_path) = self
            .resolve_storage_dir(
                request.workspace_id.as_deref(),
                &request.workspace_path,
                request.remote_connection_id.as_deref(),
                request.remote_ssh_host.as_deref(),
            )
            .await?;
        let records = SessionMetadataStore::new(&storage_path)
            .list_metadata()
            .await
            .map_err(|error| backend_err(error.to_string()))?;
        Ok(records
            .into_iter()
            .map(|meta| AgentSessionSummary {
                session_id: meta.session_id,
                session_name: meta.session_name,
                agent_type: meta.agent_type,
                model_id: if meta.model_name.is_empty() {
                    None
                } else {
                    Some(meta.model_name)
                },
                reasoning_preset: None,
                last_user_dialog_agent_type: meta.last_user_dialog_agent_type,
                last_submitted_agent_type: meta.last_submitted_agent_type,
                turn_count: meta.turn_count,
                created_at_ms: meta.created_at,
                last_active_at_ms: meta.last_active_at,
            })
            .collect())
    }

    async fn delete_session(&self, request: AgentSessionDeleteRequest) -> PortResult<()> {
        let lock = self.lock_for_session(&request.session_id);
        let _guard = lock.lock().await;
        let (_, _, storage_path) = self
            .resolve_storage_dir(
                request.workspace_id.as_deref(),
                &request.workspace_path,
                request.remote_connection_id.as_deref(),
                request.remote_ssh_host.as_deref(),
            )
            .await?;
        self.kernel_manager
            .close_and_delete_session(&request.session_id)
            .await;
        SessionMetadataStore::new(&storage_path)
            .delete_session_dir_and_index(&request.session_id)
            .await
            .map_err(|error| backend_err(error.to_string()))
    }

    async fn rename_session(&self, request: AgentSessionRenameRequest) -> PortResult<()> {
        let lock = self.lock_for_session(&request.session_id);
        let _guard = lock.lock().await;
        let (_, _, storage_path) = self
            .resolve_storage_dir(
                request.workspace_id.as_deref(),
                &request.workspace_path,
                request.remote_connection_id.as_deref(),
                request.remote_ssh_host.as_deref(),
            )
            .await?;
        let store = SessionMetadataStore::new(&storage_path);
        let Some(mut metadata) = store
            .load_metadata(&request.session_id)
            .await
            .map_err(|error| backend_err(error.to_string()))?
        else {
            return Err(not_found_err(format!(
                "Session metadata not found: {}",
                request.session_id
            )));
        };
        let mut incoming = metadata.clone();
        incoming.session_name = request.session_name.trim().to_string();
        metadata.session_name = incoming.session_name.clone();
        apply_session_title_metadata(&mut metadata, &incoming);
        store
            .save_metadata(&metadata)
            .await
            .map_err(|error| backend_err(error.to_string()))?;
        let _ = Self::persist_state_json_patch(&storage_path, &request.session_id, |obj| {
            obj.insert(
                "session_name".to_string(),
                serde_json::Value::String(metadata.session_name.clone()),
            );
        })
        .await;
        Ok(())
    }

    async fn archive_session(&self, request: AgentSessionArchiveRequest) -> PortResult<()> {
        self.set_session_archived(AgentSessionArchiveStateRequest {
            workspace_id: request.workspace_id,
            workspace_path: request.workspace_path,
            session_id: request.session_id,
            archived: true,
            remote_connection_id: request.remote_connection_id,
            remote_ssh_host: request.remote_ssh_host,
        })
        .await
    }

    async fn set_session_archived(
        &self,
        request: AgentSessionArchiveStateRequest,
    ) -> PortResult<()> {
        let lock = self.lock_for_session(&request.session_id);
        let _guard = lock.lock().await;
        let (_, _, storage_path) = self
            .resolve_storage_dir(
                request.workspace_id.as_deref(),
                &request.workspace_path,
                request.remote_connection_id.as_deref(),
                request.remote_ssh_host.as_deref(),
            )
            .await?;
        let store = SessionMetadataStore::new(&storage_path);
        let Some(mut metadata) = store
            .load_metadata(&request.session_id)
            .await
            .map_err(|error| backend_err(error.to_string()))?
        else {
            return Err(not_found_err(format!(
                "Session metadata not found: {}",
                request.session_id
            )));
        };
        metadata.status = if request.archived {
            SessionStatus::Archived
        } else {
            SessionStatus::Active
        };
        store
            .save_metadata(&metadata)
            .await
            .map_err(|error| backend_err(error.to_string()))
    }

    async fn resolve_session_workspace_binding(
        &self,
        request: AgentSessionWorkspaceRequest,
    ) -> PortResult<Option<AgentSessionWorkspaceBinding>> {
        let Some((workspace, _, meta)) = self
            .find_session_storage_with_workspace(&request.session_id)
            .await
        else {
            return Ok(None);
        };
        let binding = WorkspaceBinding::resolve(&workspace.id).await.ok();
        Ok(Some(build_agent_session_workspace_binding(
            &workspace,
            binding.as_ref(),
            meta,
        )))
    }
}

#[async_trait]
impl AgentSessionLineagePort for DesktopAgentRuntimePorts {
    async fn get_session_lineage(
        &self,
        request: AgentSessionLineageRequest,
    ) -> PortResult<Option<AgentSessionLineageSnapshot>> {
        let (workspace, storage_path) = self
            .resolve_workspace_and_storage(
                request.workspace_id.as_deref(),
                &request.workspace_path,
                request.remote_connection_id.as_deref(),
                request.remote_ssh_host.as_deref(),
            )
            .await?;
        let all_metadata = SessionMetadataStore::new(&storage_path)
            .list_metadata_including_internal()
            .await
            .map_err(|error| backend_err(error.to_string()))?;
        let Some(snapshot) = build_session_lineage_snapshot(all_metadata, &request.anchor_session_id)
        else {
            return Ok(None);
        };
        let sessions = snapshot
            .sessions
            .into_iter()
            .map(|meta| {
                let rel = normalized_session_relationship(&meta);
                let (remote_connection_id, remote_ssh_host) = lineage_remote_fields(
                    &workspace,
                    request.remote_connection_id.as_deref(),
                    request.remote_ssh_host.as_deref(),
                    meta.workspace_hostname.as_deref(),
                );
                AgentSessionLineageEntry {
                    active_turn_id: self.kernel_manager.active_turn_id(&meta.session_id),
                    session_id: meta.session_id,
                    session_name: meta.session_name,
                    agent_type: meta.agent_type,
                    created_at_ms: meta.created_at,
                    status: match meta.status {
                        SessionStatus::Active => AgentSessionLifecycleStatus::Active,
                        SessionStatus::Archived => AgentSessionLifecycleStatus::Archived,
                        SessionStatus::Completed => AgentSessionLifecycleStatus::Completed,
                    },
                    parent_session_id: rel.as_ref().and_then(|r| r.parent_session_id.clone()),
                    parent_tool_call_id: rel.as_ref().and_then(|r| r.parent_tool_call_id.clone()),
                    subagent_type: rel.as_ref().and_then(|r| r.subagent_type.clone()),
                    agent_id: None,
                    workspace_id: meta.workspace_id,
                    workspace_path: meta.workspace_path,
                    remote_connection_id,
                    remote_ssh_host,
                    unread_completion: meta.unread_completion,
                    needs_user_attention: meta.needs_user_attention,
                }
            })
            .collect();
        Ok(Some(AgentSessionLineageSnapshot {
            root_session_id: snapshot.root_session_id,
            sessions,
        }))
    }

    async fn read_lineage_session_transcript(
        &self,
        request: AgentSessionLineageTranscriptRequest,
    ) -> PortResult<AgentSessionLineageInspection> {
        let (_, _, storage_path) = self
            .resolve_storage_dir(
                request.workspace_id.as_deref(),
                &request.workspace_path,
                request.remote_connection_id.as_deref(),
                request.remote_ssh_host.as_deref(),
            )
            .await?;
        let _turns = Self::load_turns(&storage_path, &request.session_id).await?;
        Ok(AgentSessionLineageInspection {
            transcript: SessionTranscript {
                session_id: request.session_id.clone(),
                messages: Vec::new(),
            },
            active_turn_id: self.kernel_manager.active_turn_id(&request.session_id),
        })
    }

    async fn cancel_lineage_session(
        &self,
        request: AgentSessionLineageCancellationRequest,
    ) -> PortResult<AgentTurnCancellationResult> {
        self.cancel_turn(AgentTurnCancellationRequest {
            session_id: request.session_id,
            turn_id: request.expected_active_turn_id,
            source: request.source,
            requester_session_id: Some(request.root_session_id),
            reason: request.reason,
            wait_timeout_ms: None,
            cancel_descendants: true,
        })
        .await
    }
}

#[async_trait]
impl AgentSessionModePort for DesktopAgentRuntimePorts {
    async fn update_session_mode(&self, request: AgentSessionModeUpdateRequest) -> PortResult<()> {
        let lock = self.lock_for_session(&request.session_id);
        let _guard = lock.lock().await;
        if let Some((_, _, storage_path, mut metadata)) =
            self.find_session_storage(&request.session_id).await
        {
            metadata.agent_type = request.mode_id.clone();
            SessionMetadataStore::new(&storage_path)
                .save_metadata(&metadata)
                .await
                .map_err(|error| backend_err(error.to_string()))?;
            let _ = Self::persist_state_json_patch(&storage_path, &request.session_id, |obj| {
                obj.insert(
                    "agent_type".to_string(),
                    serde_json::Value::String(request.mode_id.clone()),
                );
            })
            .await;
        }
        Ok(())
    }
}

#[async_trait]
impl AgentSessionModelPort for DesktopAgentRuntimePorts {
    async fn update_session_model_selection(
        &self,
        request: AgentSessionModelSelectionUpdateRequest,
    ) -> PortResult<()> {
        let lock = self.lock_for_session(&request.session_id);
        let _guard = lock.lock().await;
        if let Some((_, _, storage_path, mut metadata)) =
            self.find_session_storage(&request.session_id).await
        {
            metadata.model_name = request.selection.model_id.clone();
            SessionMetadataStore::new(&storage_path)
                .save_metadata(&metadata)
                .await
                .map_err(|error| backend_err(error.to_string()))?;
            let _ = Self::persist_state_json_patch(&storage_path, &request.session_id, |obj| {
                let config = obj
                    .entry("config")
                    .or_insert_with(|| serde_json::json!({}));
                if let Some(cfg) = config.as_object_mut() {
                    cfg.insert(
                        "model_id".to_string(),
                        serde_json::Value::String(request.selection.model_id.clone()),
                    );
                    if let Some(preset) = &request.selection.reasoning_preset {
                        cfg.insert(
                            "reasoning_preset".to_string(),
                            serde_json::Value::String(preset.clone()),
                        );
                    }
                }
            })
            .await;
        }
        Ok(())
    }

    async fn update_session_model_target(
        &self,
        session_id: &str,
        selection: openbitfun_core_types::model_pool::ModelSelection,
    ) -> PortResult<openbitfun_core_types::model_pool::SessionModelTarget> {
        let model_id = match &selection {
            openbitfun_core_types::model_pool::ModelSelection::Model { model_ref } => {
                model_ref.clone()
            }
            openbitfun_core_types::model_pool::ModelSelection::Pool { pool_id } => pool_id.clone(),
        };
        let lock = self.lock_for_session(session_id);
        let _guard = lock.lock().await;
        if let Some((_, _, storage_path, mut metadata)) =
            self.find_session_storage(session_id).await
        {
            metadata.model_name = model_id;
            SessionMetadataStore::new(&storage_path)
                .save_metadata(&metadata)
                .await
                .map_err(|error| backend_err(error.to_string()))?;
            let _ = Self::persist_state_json_patch(&storage_path, session_id, |obj| {
                let config = obj
                    .entry("config")
                    .or_insert_with(|| serde_json::json!({}));
                if let Some(cfg) = config.as_object_mut() {
                    match &selection {
                        openbitfun_core_types::model_pool::ModelSelection::Model { model_ref } => {
                            cfg.insert(
                                "model_id".to_string(),
                                serde_json::Value::String(model_ref.clone()),
                            );
                            cfg.remove("model_pool_id");
                        }
                        openbitfun_core_types::model_pool::ModelSelection::Pool { pool_id } => {
                            cfg.insert(
                                "model_pool_id".to_string(),
                                serde_json::Value::String(pool_id.clone()),
                            );
                        }
                    }
                }
            })
            .await;
        }
        Ok(openbitfun_core_types::model_pool::SessionModelTarget {
            session_id: session_id.to_string(),
            selection,
            reasoning_preset: None,
            binding: None,
        })
    }
}

#[async_trait]
impl AgentSessionForkPort for DesktopAgentRuntimePorts {
    async fn fork_session(
        &self,
        request: AgentSessionForkRequest,
    ) -> PortResult<AgentSessionForkResult> {
        self.fork_impl(
            request.workspace_id.as_deref(),
            &request.workspace_path,
            request.remote_connection_id.as_deref(),
            request.remote_ssh_host.as_deref(),
            &request.source_session_id,
            None,
        )
        .await
    }

    async fn fork_session_at_turn(
        &self,
        request: AgentSessionForkAtTurnRequest,
    ) -> PortResult<AgentSessionForkResult> {
        self.fork_impl(
            request.workspace_id.as_deref(),
            &request.workspace_path,
            request.remote_connection_id.as_deref(),
            request.remote_ssh_host.as_deref(),
            &request.source_session_id,
            Some(request.source_turn_id.as_str()),
        )
        .await
    }
}

impl DesktopAgentRuntimePorts {
    async fn fork_impl(
        &self,
        workspace_id: Option<&str>,
        workspace_path: &str,
        remote_connection_id: Option<&str>,
        remote_ssh_host: Option<&str>,
        source_session_id: &str,
        through_turn_id: Option<&str>,
    ) -> PortResult<AgentSessionForkResult> {
        let (_, resolved_ws_path, storage_path) = self
            .resolve_storage_dir(
                workspace_id,
                workspace_path,
                remote_connection_id,
                remote_ssh_host,
            )
            .await?;
        let store = SessionMetadataStore::new(&storage_path);
        let Some(source_metadata) = store
            .load_metadata(source_session_id)
            .await
            .map_err(|error| backend_err(error.to_string()))?
        else {
            return Err(not_found_err(format!(
                "Source session metadata not found: {source_session_id}"
            )));
        };
        let all_metadata = store
            .list_metadata_including_internal()
            .await
            .map_err(|error| backend_err(error.to_string()))?;
        let all_turns = Self::load_turns(&storage_path, source_session_id).await?;
        let copied_turns: Vec<DialogTurnData> = match through_turn_id {
            Some(target_id) => {
                let Some(pos) = all_turns.iter().position(|t| t.turn_id == target_id) else {
                    return Err(not_found_err(format!(
                        "Turn '{target_id}' not found in session '{source_session_id}'"
                    )));
                };
                all_turns.into_iter().take(pos + 1).collect()
            }
            None => all_turns,
        };

        let target_session_id = uuid::Uuid::new_v4().to_string();
        let branch_lineage = resolve_branch_session_lineage(
            &source_metadata,
            &source_metadata.session_name,
            &all_metadata,
        );
        let target_session_name = format_branch_session_name(
            &branch_lineage.base_session_name,
            branch_lineage.ordinal,
        );
        let now_ms = now_millis_u64();

        let layout = SessionStorageLayout::new(&storage_path);
        layout
            .ensure_turns_dir(&target_session_id)
            .await
            .map_err(|error| backend_err(error.to_string()))?;

        let mut normalized_turns = Vec::with_capacity(copied_turns.len());
        for (idx, mut turn) in copied_turns.into_iter().enumerate() {
            turn.session_id = target_session_id.clone();
            turn.turn_index = idx;
            let turn_path = layout.turn_path(&target_session_id, idx);
            let stored = StoredDialogTurnFile::new(turn.clone());
            JsonFileStore
                .write_atomic(&turn_path, &stored)
                .await
                .map_err(|error| backend_err(error.to_string()))?;
            normalized_turns.push(turn);
        }

        let source_turn_id = normalized_turns
            .last()
            .map(|t| t.turn_id.as_str())
            .unwrap_or("");
        let source_turn_index = normalized_turns.last().map(|t| t.turn_index).unwrap_or(0);
        let mut target_metadata = build_branched_session_metadata(BranchSessionMetadataFacts {
            source_metadata: &source_metadata,
            target_session_id: target_session_id.clone(),
            target_session_name,
            target_agent_type: source_metadata.agent_type.clone(),
            source_session_id,
            source_turn_id,
            source_turn_index,
            boundary: SessionBranchBoundary::ThroughTurn,
            branched_turns: &normalized_turns,
            branch_lineage: &branch_lineage,
            now_ms,
        });

        refresh_session_metadata_from_turns(
            &mut target_metadata,
            &resolved_ws_path,
            &normalized_turns,
            now_ms,
        );
        store
            .save_metadata(&target_metadata)
            .await
            .map_err(|error| backend_err(error.to_string()))?;

        Ok(AgentSessionForkResult {
            session_id: target_session_id,
            session_name: target_metadata.session_name,
            agent_type: target_metadata.agent_type,
        })
    }
}

#[async_trait]
impl AgentSessionRevertPort for DesktopAgentRuntimePorts {
    async fn undo_session(
        &self,
        _request: AgentSessionRevertRequest,
    ) -> PortResult<AgentSessionRevertResult> {
        Err(PortError::new(
            PortErrorKind::NotAvailable,
            "legacy undo_session is replaced by turn checkpoint rewind",
        ))
    }

    async fn redo_session(
        &self,
        _request: AgentSessionRevertRequest,
    ) -> PortResult<AgentSessionRevertResult> {
        Err(PortError::new(
            PortErrorKind::NotAvailable,
            "legacy redo_session is replaced by turn checkpoint rewind",
        ))
    }

    async fn rollback_session_to_turn(
        &self,
        request: AgentSessionRollbackToTurnRequest,
    ) -> PortResult<AgentSessionRollbackToTurnOutcome> {
        let lock = self.lock_for_session(&request.session_id);
        let _guard = lock.lock().await;
        if self.kernel_manager.is_session_busy(&request.session_id) {
            return Err(validation_err(
                "Session rollback requires an idle session with an empty queue",
            ));
        }

        let Some((ws_id, ws_path, storage_path, mut metadata)) =
            self.find_session_storage(&request.session_id).await
        else {
            return Err(not_found_err(format!(
                "Session metadata not found: {}",
                request.session_id
            )));
        };

        let turns = Self::load_turns(&storage_path, &request.session_id).await?;
        let Some(target_turn) = turns.iter().find(|t| t.turn_id == request.target_turn_id) else {
            return Err(not_found_err(format!(
                "Turn '{}' not found in session '{}'",
                request.target_turn_id, request.session_id
            )));
        };
        let boundary = target_turn.turn_index;
        let discarded_ids: HashSet<String> = turns
            .iter()
            .filter(|t| t.turn_index >= boundary)
            .map(|t| t.turn_id.clone())
            .collect();
        let retired_turn_ids: Vec<String> = turns
            .iter()
            .filter(|t| t.turn_index >= boundary)
            .map(|t| t.turn_id.clone())
            .collect();
        let surviving: Vec<DialogTurnData> = turns
            .into_iter()
            .filter(|t| t.turn_index < boundary)
            .collect();

        if let Ok(manager) =
            openbitfun_core::service::snapshot::ensure_snapshot_manager_for_workspace(&ws_id)
        {
            let _ = manager
                .rollback_workspace_files_to_boundary(&request.session_id, boundary)
                .await;
        }

        let store = SessionMetadataStore::new(&storage_path);
        if let Ok(all_meta) = store.list_metadata_including_internal().await {
            let cascade =
                collect_hidden_subagent_cascade(all_meta, &request.session_id, &discarded_ids);
            for child_id in cascade {
                let _ = store.delete_session_dir_and_index(&child_id).await;
            }
        }

        let layout = SessionStorageLayout::new(&storage_path);
        layout
            .delete_indexed_turn_paths_from(&request.session_id, boundary)
            .await
            .map_err(|error| backend_err(error.to_string()))?;
        let _ = tokio::fs::remove_file(layout.turn_catalog_path(&request.session_id)).await;

        refresh_session_metadata_from_turns(&mut metadata, &ws_path, &surviving, now_millis_u64());
        store
            .save_metadata(&metadata)
            .await
            .map_err(|error| backend_err(error.to_string()))?;

        Ok(AgentSessionRollbackToTurnOutcome::Completed {
            result: AgentSessionRevertResult {
                session_id: request.session_id,
                transcript: SessionTranscript {
                    session_id: metadata.session_id,
                    messages: Vec::new(),
                },
                composer: AgentSessionComposerUpdate::Preserve,
                retired_turn_ids,
                changed: !discarded_ids.is_empty(),
                hidden_turn_count: discarded_ids.len(),
                boundary_storage_turn_index: Some(boundary),
                target_turn_id: Some(request.target_turn_id),
                restored_files: Vec::new(),
                reload_required: true,
                reload_reason: None,
            },
        })
    }
}

#[async_trait]
impl AgentSessionUsagePort for DesktopAgentRuntimePorts {
    async fn generate_session_usage(
        &self,
        _request: AgentSessionUsageRequest,
    ) -> PortResult<SessionUsageReport> {
        Err(PortError::new(
            PortErrorKind::NotAvailable,
            "session usage report generation is not yet available without legacy agent-runtime",
        ))
    }
}

#[async_trait]
impl AgentLocalCommandTurnPort for DesktopAgentRuntimePorts {
    async fn record_completed_local_command_turn(
        &self,
        request: AgentLocalCommandTurnRecordRequest,
    ) -> PortResult<AgentLocalCommandTurnRecordResult> {
        let lock = self.lock_for_session(&request.session_id);
        let _guard = lock.lock().await;
        let Some((_, ws_path, storage_path, mut metadata)) =
            self.find_session_storage(&request.session_id).await
        else {
            return Err(not_found_err(format!(
                "Session metadata not found: {}",
                request.session_id
            )));
        };

        let mut turns = Self::load_turns(&storage_path, &request.session_id).await?;
        let next_index = turns
            .iter()
            .map(|t| t.turn_index + 1)
            .max()
            .unwrap_or(0);
        let turn_id = request
            .turn_id
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let timestamp = request.timestamp_ms.unwrap_or_else(now_millis_u64);
        let mut turn = DialogTurnData::new_with_kind(
            DialogTurnKind::LocalCommand,
            turn_id.clone(),
            next_index,
            request.session_id.clone(),
            None,
            UserMessageData {
                id: format!("local-cmd-user-{turn_id}"),
                content: request.content,
                timestamp,
                metadata: if request.metadata.is_empty() {
                    None
                } else {
                    Some(serde_json::Value::Object(request.metadata))
                },
            },
        );
        turn.timestamp = timestamp;
        turn.status = TurnStatus::Completed;

        let layout = SessionStorageLayout::new(&storage_path);
        layout
            .ensure_turns_dir(&request.session_id)
            .await
            .map_err(|error| backend_err(error.to_string()))?;
        let turn_path = layout.turn_path(&request.session_id, next_index);
        JsonFileStore
            .write_atomic(&turn_path, &StoredDialogTurnFile::new(turn.clone()))
            .await
            .map_err(|error| backend_err(error.to_string()))?;

        turns.push(turn);
        refresh_session_metadata_from_turns(&mut metadata, &ws_path, &turns, timestamp);
        SessionMetadataStore::new(&storage_path)
            .save_metadata(&metadata)
            .await
            .map_err(|error| backend_err(error.to_string()))?;

        Ok(AgentLocalCommandTurnRecordResult {
            turn_id,
            storage_turn_index: next_index,
        })
    }
}

pub(crate) fn build_desktop_agent_runtime(
    kernel_manager: Arc<DesktopKernelManager>,
    workspace_service: Arc<WorkspaceService>,
    token_usage_service: Arc<TokenUsageService>,
    session_event_journal: Arc<SessionEventJournal>,
    session_locks: Arc<DashMap<String, Arc<tokio::sync::Mutex<()>>>>,
) -> Result<AgentRuntime, String> {
    let permission_manager = desktop_permission_request_manager()?;
    let ports = Arc::new(DesktopAgentRuntimePorts {
        kernel_manager,
        workspace_service,
        _token_usage_service: token_usage_service,
        session_locks,
        queue_epoch: uuid::Uuid::new_v4().to_string(),
        queue_receipts: Arc::new(DashMap::new()),
    });

    AgentRuntimeBuilder::new()
        .with_submission_port(ports.clone())
        .with_dialog_turn_port(ports.clone())
        .with_cancellation_port(ports.clone())
        .with_session_management_port(ports.clone())
        .with_session_lineage_port(ports.clone())
        .with_session_mode_port(ports.clone())
        .with_session_model_port(ports.clone())
        .with_session_fork_port(ports.clone())
        .with_session_revert_port(ports.clone())
        .with_session_usage_port(ports.clone())
        .with_local_command_turn_port(ports)
        .with_permission_request_manager(permission_manager)
        .with_session_event_journal(session_event_journal)
        .build()
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use openbitfun_core::service::config::{ConfigManagerSettings, ConfigService};
    use openbitfun_core::service::workspace::{WorkspaceInfoRuntimeExt, WorkspaceOpenOptions};
    use openbitfun_services_core::workspace_identity::{
        WorkspaceSessionIdentity, LOCAL_WORKSPACE_SSH_HOST,
    };

    async fn make_local_workspace_info(kind: WorkspaceKind, root: PathBuf) -> WorkspaceInfo {
        let mut info = WorkspaceInfo::new_without_worktree(root, WorkspaceOpenOptions::default())
            .await
            .expect("create workspace info");
        info.workspace_kind = kind;
        if info.workspace_kind == WorkspaceKind::Assistant {
            info.assistant_id = Some("7dfb0544".to_string());
        }
        info
    }

    async fn make_remote_workspace_info(
        root: &str,
        connection_id: &str,
        ssh_host: &str,
    ) -> WorkspaceInfo {
        WorkspaceInfo::new_without_worktree(
            PathBuf::from(root),
            WorkspaceOpenOptions {
                workspace_kind: WorkspaceKind::Remote,
                remote_connection_id: Some(connection_id.to_string()),
                remote_ssh_host: Some(ssh_host.to_string()),
                ..WorkspaceOpenOptions::default()
            },
        )
        .await
        .expect("create remote workspace info")
    }

    #[tokio::test]
    async fn local_assistant_metadata_with_localhost_hostname_never_becomes_remote_binding() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = make_local_workspace_info(WorkspaceKind::Assistant, tmp.path().to_path_buf()).await;
        let mut meta = SessionMetadata::new(
            "a7c89ca7-e951-4433-b1ac-a1a814ee4506".into(),
            "kejike网站SEO与必应收录".into(),
            "Standard".into(),
            "glm-5.3-flash".into(),
        );
        meta.workspace_id = Some(ws.id.clone());
        meta.project_workspace_id = Some(ws.id.clone());
        meta.workspace_path = Some(ws.root_path.to_string_lossy().into_owned());
        meta.project_workspace_path = Some(ws.root_path.to_string_lossy().into_owned());
        meta.workspace_hostname = Some(LOCAL_WORKSPACE_SSH_HOST.to_string());

        let mut wb = WorkspaceBinding::new(Some(ws.id.clone()), ws.root_path.clone());
        wb.session_identity.workspace_kind = WorkspaceKind::Assistant;

        let resolved_with_wb = build_agent_session_workspace_binding(&ws, Some(&wb), meta.clone());
        assert_eq!(resolved_with_wb.workspace_kind, Some(WorkspaceKind::Assistant));
        assert_eq!(resolved_with_wb.workspace_id.as_deref(), Some(ws.id.as_str()));
        assert_eq!(
            resolved_with_wb.project_workspace_id.as_deref(),
            Some(ws.id.as_str())
        );
        assert_eq!(resolved_with_wb.remote_connection_id, None);
        assert_eq!(resolved_with_wb.remote_ssh_host, None);
        assert!(!crate::api::flint_api::turns::is_remote_workspace_binding(
            &resolved_with_wb
        ));

        let resolved_without_wb = build_agent_session_workspace_binding(&ws, None, meta);
        assert_eq!(
            resolved_without_wb.workspace_kind,
            Some(WorkspaceKind::Assistant)
        );
        assert_eq!(resolved_without_wb.remote_connection_id, None);
        assert_eq!(resolved_without_wb.remote_ssh_host, None);
        assert!(!crate::api::flint_api::turns::is_remote_workspace_binding(
            &resolved_without_wb
        ));
    }

    #[tokio::test]
    async fn local_normal_metadata_with_localhost_hostname_never_becomes_remote_binding() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = make_local_workspace_info(WorkspaceKind::Normal, tmp.path().to_path_buf()).await;
        let mut meta = SessionMetadata::new(
            "bab25868-e4f1-485a-a500-0d68ca52a916".into(),
            "acp local chat".into(),
            "acp:antigravity".into(),
            "gemini-4-neon".into(),
        );
        meta.workspace_hostname = Some(LOCAL_WORKSPACE_SSH_HOST.to_string());

        let resolved = build_agent_session_workspace_binding(&ws, None, meta);
        assert_eq!(resolved.workspace_kind, Some(WorkspaceKind::Normal));
        assert_eq!(resolved.remote_connection_id, None);
        assert_eq!(resolved.remote_ssh_host, None);
        assert!(!crate::api::flint_api::turns::is_remote_workspace_binding(
            &resolved
        ));
    }

    #[tokio::test]
    async fn remote_workspace_binding_preserves_ssh_host_including_ssh_tunnel_localhost() {
        let remote_ip = make_remote_workspace_info(
            "/www/wwwroot/www.kejike.top",
            "ssh-seoul",
            "40.82.153.145",
        )
        .await;
        let identity = WorkspaceSessionIdentity {
            workspace_kind: WorkspaceKind::Remote,
            hostname: "40.82.153.145".to_string(),
            logical_workspace_path: "/www/wwwroot/www.kejike.top".to_string(),
            remote_connection_id: Some("ssh-seoul".to_string()),
        };
        let wb = WorkspaceBinding::new_remote(
            Some(remote_ip.id.clone()),
            PathBuf::from("/www/wwwroot/www.kejike.top"),
            "ssh-seoul".to_string(),
            "40.82.153.145".to_string(),
            identity,
        );
        let meta = SessionMetadata::new(
            "remote-sess-1".into(),
            "remote".into(),
            "Standard".into(),
            "primary".into(),
        );
        let resolved = build_agent_session_workspace_binding(&remote_ip, Some(&wb), meta.clone());
        assert_eq!(resolved.workspace_kind, Some(WorkspaceKind::Remote));
        assert_eq!(resolved.remote_connection_id.as_deref(), Some("ssh-seoul"));
        assert_eq!(resolved.remote_ssh_host.as_deref(), Some("40.82.153.145"));
        assert!(crate::api::flint_api::turns::is_remote_workspace_binding(
            &resolved
        ));

        let remote_tunnel = make_remote_workspace_info(
            "/workspace/container",
            "ssh-localhost-2222",
            "localhost",
        )
        .await;
        let tunnel_resolved = build_agent_session_workspace_binding(&remote_tunnel, None, meta);
        assert_eq!(tunnel_resolved.workspace_kind, Some(WorkspaceKind::Remote));
        assert_eq!(
            tunnel_resolved.remote_connection_id.as_deref(),
            Some("ssh-localhost-2222")
        );
        assert_eq!(tunnel_resolved.remote_ssh_host.as_deref(), Some("localhost"));
        assert!(crate::api::flint_api::turns::is_remote_workspace_binding(
            &tunnel_resolved
        ));
    }

    #[tokio::test]
    async fn lineage_remote_fields_omits_localhost_for_local_workspaces_and_keeps_remote_host() {
        let tmp = tempfile::tempdir().unwrap();
        let local =
            make_local_workspace_info(WorkspaceKind::Assistant, tmp.path().to_path_buf()).await;
        assert_eq!(
            lineage_remote_fields(
                &local,
                Some("stale-conn"),
                Some("stale-host"),
                Some(LOCAL_WORKSPACE_SSH_HOST),
            ),
            (None, None)
        );

        let remote = make_remote_workspace_info(
            "/srv/app",
            "ssh-seoul",
            "40.82.153.145",
        )
        .await;
        assert_eq!(
            lineage_remote_fields(&remote, None, None, Some("40.82.153.145")),
            (Some("ssh-seoul".into()), Some("40.82.153.145".into()))
        );
    }

    #[tokio::test]
    async fn resolve_session_workspace_binding_reuses_cold_cross_assistant_localhost_sessions() {
        let tmp = tempfile::tempdir().unwrap();
        let user_root = tmp.path().join("flint-home");
        std::fs::create_dir_all(&user_root).unwrap();

        let workspace_service = Arc::new(WorkspaceService::new_isolated_for_tests(user_root.clone()).await);
        let assistant_mo = workspace_service
            .create_assistant_workspace(Some("7dfb0544".to_string()))
            .await
            .expect("create assistant 7dfb0544");
        let assistant_ha = workspace_service
            .create_assistant_workspace(Some("aa1c1da7".to_string()))
            .await
            .expect("create assistant aa1c1da7");

        let path_manager = Arc::new(PathManager::with_user_root_for_tests(user_root.clone()));
        let config_service = Arc::new(
            ConfigService::with_settings(ConfigManagerSettings {
                path_manager: Some(path_manager.clone()),
                auto_save: false,
                backup_count: 0,
            })
            .await
            .expect("config service"),
        );
        let token_usage_service = Arc::new(
            TokenUsageService::new(path_manager.clone())
                .await
                .expect("token usage service"),
        );
        let kernel_manager = Arc::new(DesktopKernelManager::new(
            tmp.path().join("kernel-sessions"),
            config_service,
            None,
        ));
        let ports = DesktopAgentRuntimePorts {
            kernel_manager,
            workspace_service: workspace_service.clone(),
            _token_usage_service: token_usage_service,
            session_locks: Arc::new(DashMap::new()),
            queue_epoch: "test-epoch".to_string(),
            queue_receipts: Arc::new(DashMap::new()),
        };

        let mo_storage = ports
            .resolve_workspace_storage_path(&assistant_mo)
            .await
            .expect("mo storage");
        let ha_storage = ports
            .resolve_workspace_storage_path(&assistant_ha)
            .await
            .expect("ha storage");

        let mut mo_meta = SessionMetadata::new(
            "a7c89ca7-e951-4433-b1ac-a1a814ee4506".into(),
            "kejike网站SEO与必应收录".into(),
            "Standard".into(),
            "glm-5.3-flash".into(),
        );
        mo_meta.workspace_id = Some(assistant_mo.id.clone());
        mo_meta.project_workspace_id = Some(assistant_mo.id.clone());
        mo_meta.workspace_path = Some(assistant_mo.root_path.to_string_lossy().into_owned());
        mo_meta.project_workspace_path =
            Some(assistant_mo.root_path.to_string_lossy().into_owned());
        mo_meta.workspace_hostname = Some(LOCAL_WORKSPACE_SSH_HOST.to_string());
        SessionMetadataStore::new(&mo_storage)
            .save_metadata(&mo_meta)
            .await
            .expect("save mo metadata");

        let mut ha_meta = SessionMetadata::new(
            "bab25868-e4f1-485a-a500-0d68ca52a916".into(),
            "super agent reuse".into(),
            "acp:antigravity".into(),
            "gemini-4-neon".into(),
        );
        ha_meta.workspace_id = Some(assistant_ha.id.clone());
        ha_meta.project_workspace_id = Some(assistant_ha.id.clone());
        ha_meta.workspace_path = Some(assistant_ha.root_path.to_string_lossy().into_owned());
        ha_meta.project_workspace_path =
            Some(assistant_ha.root_path.to_string_lossy().into_owned());
        ha_meta.workspace_hostname = Some(LOCAL_WORKSPACE_SSH_HOST.to_string());
        SessionMetadataStore::new(&ha_storage)
            .save_metadata(&ha_meta)
            .await
            .expect("save ha metadata");

        for (sid, expected_ws_id) in [
            (mo_meta.session_id.as_str(), assistant_mo.id.as_str()),
            (ha_meta.session_id.as_str(), assistant_ha.id.as_str()),
        ] {
            let binding = ports
                .resolve_session_workspace_binding(AgentSessionWorkspaceRequest {
                    session_id: sid.to_string(),
                })
                .await
                .expect("resolve binding")
                .expect("binding present");
            assert_eq!(binding.workspace_id.as_deref(), Some(expected_ws_id));
            assert_eq!(binding.workspace_kind, Some(WorkspaceKind::Assistant));
            assert_eq!(binding.remote_connection_id, None);
            assert_eq!(binding.remote_ssh_host, None);
            assert!(!crate::api::flint_api::turns::is_remote_workspace_binding(
                &binding
            ));
        }

        let lineage = ports
            .get_session_lineage(AgentSessionLineageRequest {
                workspace_id: Some(assistant_mo.id.clone()),
                workspace_path: assistant_mo.root_path.to_string_lossy().into_owned(),
                anchor_session_id: mo_meta.session_id.clone(),
                remote_connection_id: None,
                remote_ssh_host: None,
            })
            .await
            .expect("lineage ok")
            .expect("lineage present");
        assert_eq!(lineage.sessions.len(), 1);
        assert_eq!(lineage.sessions[0].remote_connection_id, None);
        assert_eq!(lineage.sessions[0].remote_ssh_host, None);

        let queue_snapshot = ports
            .manage_dialog_queue(DialogQueueRequest {
                session_id: mo_meta.session_id.clone(),
                queue_epoch: None,
                action: DialogQueueAction::List,
            })
            .await
            .expect("native dialog queue list must be supported");
        assert_eq!(queue_snapshot.session_id, mo_meta.session_id);
        assert_eq!(queue_snapshot.queue_epoch, "test-epoch");
        assert!(queue_snapshot.items.is_empty());
    }
}

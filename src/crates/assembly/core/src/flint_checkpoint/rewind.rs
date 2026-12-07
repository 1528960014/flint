use super::service::same_workspace_path;
use super::{
    now_ms, store::validate_session_id, AgentSessionComposerUpdate, CheckpointError, RewindRequest,
    RewindResult, RewindSessionToTurnRequest, RewindSessionToTurnResult, TurnCheckpointService,
};
#[cfg(feature = "agent-runtime")]
use crate::agentic::coordination::{ConversationCoordinator, DialogScheduler};
#[cfg(feature = "agent-runtime")]
use crate::agentic::events::AgenticEvent;
use crate::service::session::revert::{
    resolve_targeted, SessionRevertPhase, SessionRevertState, SessionRevertTransition,
    SESSION_REVERT_SCHEMA_VERSION,
};
#[cfg(feature = "agent-runtime")]
use crate::service::session::CoreSessionStorePort;
use crate::service::session::{
    collect_hidden_subagent_cascade, refresh_session_metadata_from_turns, DialogTurnData,
    SessionMetadataStore, SessionStorageLayout, SessionWriteLock, StoredDialogTurnFile,
};
use crate::service::workspace::{get_global_workspace_service, WorkspaceKind};
use crate::service::workspace_binding::WorkspaceBinding;
use async_trait::async_trait;
use openbitfun_services_core::json_store::JsonFileStore;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
#[cfg(feature = "agent-runtime")]
use std::time::Duration;

pub struct RewindMaintenancePermit {
    pub retired_turn_ids: Vec<String>,
    pub _guard: Option<Box<dyn Send + Sync>>,
}

impl Default for RewindMaintenancePermit {
    fn default() -> Self {
        Self {
            retired_turn_ids: Vec::new(),
            _guard: None,
        }
    }
}

#[async_trait]
pub trait SessionRewindHost: Send + Sync {
    async fn begin_idle_rewind(
        &self,
        session_id: &str,
        storage_path: &Path,
    ) -> Result<RewindMaintenancePermit, CheckpointError>;

    async fn on_history_truncated(
        &self,
        session_id: &str,
        storage_path: &Path,
        boundary_turn: usize,
        retired_turn_ids: &[String],
    ) -> Result<(), CheckpointError>;
}

fn compute_turn_catalog_revision(turns: &[&DialogTurnData]) -> String {
    let mut indices: Vec<usize> = turns.iter().map(|turn| turn.turn_index).collect();
    indices.sort_unstable();
    let mut hasher = Sha256::new();
    hasher.update((indices.len() as u64).to_le_bytes());
    for (ordinal, storage_turn_index) in indices.into_iter().enumerate() {
        hasher.update((ordinal as u64).to_le_bytes());
        hasher.update((storage_turn_index as u64).to_le_bytes());
    }
    let digest = hasher.finalize();
    format!("v2-{}", hex::encode(&digest[..8]))
}

async fn load_turns_from_layout(
    layout: &SessionStorageLayout,
    store: &JsonFileStore,
    session_id: &str,
) -> Result<Vec<DialogTurnData>, CheckpointError> {
    let paths = layout
        .list_indexed_turn_paths(session_id)
        .await
        .map_err(|source| CheckpointError::Io {
            path: layout.turns_dir(session_id).display().to_string(),
            source,
        })?;
    let mut turns = Vec::with_capacity(paths.len());
    for (_, path) in paths {
        let Some(stored) = store
            .read_optional::<StoredDialogTurnFile>(&path)
            .await
            .map_err(|error| CheckpointError::InvalidRequest(error.to_string()))?
        else {
            continue;
        };
        turns.push(stored.turn);
    }
    turns.sort_by_key(|turn| turn.turn_index);
    Ok(turns)
}

async fn prune_snapshots_from(
    layout: &SessionStorageLayout,
    session_id: &str,
    boundary_turn: usize,
) {
    let snapshots_dir = layout.snapshots_dir(session_id);
    if let Ok(mut entries) = tokio::fs::read_dir(&snapshots_dir).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let file_name = entry.file_name();
            let name = file_name.to_string_lossy();
            let parsed_index = name
                .strip_prefix("context-")
                .or_else(|| name.strip_prefix("skill-agent-"))
                .and_then(|rest| rest.strip_suffix(".json"))
                .and_then(|digits| digits.parse::<usize>().ok());
            if parsed_index.is_some_and(|idx| idx >= boundary_turn) {
                let _ = tokio::fs::remove_file(entry.path()).await;
            }
        }
    }
    let _ = tokio::fs::remove_file(layout.turn_catalog_path(session_id)).await;
}

impl TurnCheckpointService {
    /// Zero-`agent-runtime` session rewind backed directly by `SessionStorageLayout`,
    /// `SessionMetadataStore`, `SessionWriteLock`, and a host-supplied [`SessionRewindHost`].
    pub async fn rewind_session_to_turn_with_host(
        self: &Arc<Self>,
        host: &dyn SessionRewindHost,
        request: &RewindSessionToTurnRequest,
    ) -> Result<RewindResult, CheckpointError> {
        validate_session_id(&request.session_id)?;
        let session_id = &request.session_id;

        let workspace_service = get_global_workspace_service().ok_or_else(|| {
            CheckpointError::InvalidRequest("Workspace service is unavailable".into())
        })?;
        let workspace = if let Some(workspace_id) = request.workspace_id.as_deref() {
            workspace_service.require_workspace(workspace_id).await?
        } else if let Some(workspace_path) = request
            .workspace_path
            .as_deref()
            .map(str::trim)
            .filter(|path| !path.is_empty())
        {
            workspace_service
                .resolve_legacy_workspace_reference(None, workspace_path, None, None)
                .await?
                .ok_or_else(|| {
                    CheckpointError::InvalidRequest(format!(
                        "Unable to resolve local workspace for '{workspace_path}'"
                    ))
                })?
        } else {
            return Err(CheckpointError::InvalidRequest(
                "Workspace id or path is required for turn rewind".into(),
            ));
        };
        if workspace.workspace_kind == WorkspaceKind::Remote {
            return Err(CheckpointError::InvalidRequest(
                "Turn rewind is unsupported for remote workspaces".into(),
            ));
        }
        if !workspace.root_path.is_dir() {
            return Err(CheckpointError::InvalidPath(
                workspace.root_path.display().to_string(),
            ));
        }
        let workspace_path_str = workspace.root_path.to_string_lossy().into_owned();
        if request
            .workspace_path
            .as_deref()
            .is_some_and(|path| !same_workspace_path(path, &workspace_path_str))
        {
            return Err(CheckpointError::InvalidRequest(
                "Requested workspace does not match the session workspace".into(),
            ));
        }

        let binding = WorkspaceBinding::resolve(&workspace.id).await?;
        if binding.is_remote() {
            return Err(CheckpointError::InvalidRequest(
                "Turn rewind is unsupported for remote workspaces".into(),
            ));
        }
        let storage_path: PathBuf = binding.session_storage_dir();

        let _write_lock = SessionWriteLock::try_acquire_for_maintenance(&storage_path, session_id)
            .map_err(|error| CheckpointError::InvalidRequest(error.to_string()))?;
        let permit = host.begin_idle_rewind(session_id, &storage_path).await?;

        let metadata_store = SessionMetadataStore::new(&storage_path);
        let mut metadata = metadata_store
            .load_metadata(session_id)
            .await
            .map_err(|error| CheckpointError::InvalidRequest(error.to_string()))?
            .ok_or_else(|| {
                CheckpointError::InvalidRequest(format!("Session metadata not found: {session_id}"))
            })?;
        if let Some(meta_ws_id) = metadata.workspace_id.as_deref() {
            if meta_ws_id != workspace.id {
                return Err(CheckpointError::InvalidRequest(
                    "Requested workspace does not match the session workspace".into(),
                ));
            }
        }

        let layout = SessionStorageLayout::new(&storage_path);
        let json_store = JsonFileStore;
        let revert_path = layout.session_dir(session_id).join("session-revert.json");
        let current: Option<SessionRevertState> = json_store
            .read_optional(&revert_path)
            .await
            .map_err(|error| CheckpointError::InvalidRequest(error.to_string()))?;
        if let Some(state) = current.as_ref() {
            if state.schema_version != SESSION_REVERT_SCHEMA_VERSION
                || state.phase != SessionRevertPhase::Staged
            {
                return Err(CheckpointError::InvalidRequest(
                    "Session has an unfinished revert; reconcile it before rewinding".into(),
                ));
            }
        }

        let turns = load_turns_from_layout(&layout, &json_store, session_id).await?;
        let is_visible = |turn: &DialogTurnData| {
            current
                .as_ref()
                .is_none_or(|state| turn.turn_index < state.boundary_turn)
        };
        if let Some(expected) = &request.expected_catalog_revision {
            let visible_refs: Vec<&DialogTurnData> =
                turns.iter().filter(|turn| is_visible(turn)).collect();
            let actual_revision = compute_turn_catalog_revision(&visible_refs);
            if *expected != actual_revision {
                return Err(CheckpointError::InvalidRequest(
                    "Session rewind target is stale".into(),
                ));
            }
        }
        if !turns
            .iter()
            .any(|turn| turn.turn_id == request.target_turn_id && is_visible(turn))
        {
            return Err(CheckpointError::InvalidRequest(
                "Rewind target is not a visible user turn".into(),
            ));
        }
        let Some(SessionRevertTransition::Stage {
            mut state,
            replacement_prompt,
            ..
        }) = resolve_targeted(&turns, &request.target_turn_id, current.as_ref())
        else {
            return Err(CheckpointError::InvalidRequest(
                "Rewind target is not a visible user turn".into(),
            ));
        };
        let boundary = u32::try_from(state.boundary_turn).map_err(|_| {
            CheckpointError::InvalidRequest(
                "Rewind target index exceeds the checkpoint index range".into(),
            )
        })?;
        if let Some(expected) = request.expected_storage_turn_index {
            if expected != boundary {
                return Err(CheckpointError::StaleTarget {
                    expected,
                    actual: boundary,
                });
            }
        }

        let mut retired_turn_ids = permit.retired_turn_ids.clone();
        let discarded_turn_ids: HashSet<String> = turns
            .iter()
            .filter(|turn| turn.turn_index >= state.boundary_turn)
            .map(|turn| turn.turn_id.clone())
            .collect();
        for turn in turns
            .iter()
            .filter(|turn| turn.turn_index >= state.boundary_turn)
        {
            if !retired_turn_ids.contains(&turn.turn_id) {
                retired_turn_ids.push(turn.turn_id.clone());
            }
        }
        let surviving_turns: Vec<DialogTurnData> = turns
            .into_iter()
            .filter(|turn| turn.turn_index < state.boundary_turn)
            .collect();

        let mut restore_request = RewindRequest::from_session_request(request);
        restore_request.workspace_id = Some(workspace.id);
        restore_request.workspace_path = Some(workspace_path_str.clone());
        restore_request.expected_storage_turn_index = Some(boundary);
        let service = Arc::clone(self);
        let (restore_request, restored) = tokio::task::spawn_blocking(move || {
            let restored = service.restore_rewind_workspace(&restore_request)?;
            Ok::<_, CheckpointError>((restore_request, restored))
        })
        .await
        .map_err(|error| CheckpointError::Worker(error.to_string()))??;
        let RewindSessionToTurnResult::Completed {
            restored_files,
            undo_snapshot_id,
            ..
        } = restored
        else {
            return Ok(restored);
        };

        state.phase = SessionRevertPhase::Committing;
        let committed: Result<(), CheckpointError> = async {
            json_store
                .write_atomic(&revert_path, &state)
                .await
                .map_err(|error| CheckpointError::InvalidRequest(error.to_string()))?;

            if let Ok(all_metadata) = metadata_store.list_metadata_including_internal().await {
                let cascade_ids = collect_hidden_subagent_cascade(
                    all_metadata,
                    session_id,
                    &discarded_turn_ids,
                );
                for child_id in cascade_ids {
                    let _ = metadata_store.delete_session_dir_and_index(&child_id).await;
                }
            }

            layout
                .delete_indexed_turn_paths_from(session_id, state.boundary_turn)
                .await
                .map_err(|source| CheckpointError::Io {
                    path: layout.turns_dir(session_id).display().to_string(),
                    source,
                })?;
            prune_snapshots_from(&layout, session_id, state.boundary_turn).await;

            let updated_ms = u64::try_from(now_ms()).unwrap_or(0);
            refresh_session_metadata_from_turns(
                &mut metadata,
                &workspace_path_str,
                &surviving_turns,
                updated_ms,
            );
            metadata_store
                .save_metadata(&metadata)
                .await
                .map_err(|error| CheckpointError::InvalidRequest(error.to_string()))?;
            let _ = tokio::fs::remove_file(&revert_path).await;
            Ok(())
        }
        .await;

        if committed.is_ok() {
            let _ = host
                .on_history_truncated(
                    session_id,
                    &storage_path,
                    state.boundary_turn,
                    &retired_turn_ids,
                )
                .await;
        }

        let service = Arc::clone(self);
        let session_id = session_id.clone();
        tokio::task::spawn_blocking(move || {
            let error = match committed {
                Ok(()) => service
                    .truncate_after_turn(&session_id, boundary)
                    .err()
                    .map(|error| error.to_string()),
                Err(error) => Some(error.to_string()),
            };
            if let Some(error) = error {
                let reason = match &undo_snapshot_id {
                    Some(id) => format!("Rewind could not finish (safety snapshot {id}): {error}"),
                    None => format!("Rewind could not finish: {error}"),
                };
                return service.rewind_recovery(&restore_request, boundary, restored_files, reason);
            }
            RewindSessionToTurnResult::Completed {
                session_id,
                retired_turn_ids,
                restored_files,
                composer: replacement_prompt.map_or(AgentSessionComposerUpdate::Preserve, |text| {
                    AgentSessionComposerUpdate::Replace { text }
                }),
                boundary_storage_turn_index: Some(boundary),
                workspace_checkpoint_truncated: true,
                undo_snapshot_id,
            }
        })
        .await
        .map_err(|error| CheckpointError::Worker(error.to_string()))
    }

    /// Rewind against the same authoritative session store and mutation boundary as legacy rollback.
    #[cfg(feature = "agent-runtime")]
    pub async fn rewind_session_to_turn(
        self: &Arc<Self>,
        coordinator: &ConversationCoordinator,
        scheduler: &DialogScheduler,
        request: &RewindSessionToTurnRequest,
    ) -> Result<RewindResult, CheckpointError> {
        validate_session_id(&request.session_id)?;
        let session_id = &request.session_id;
        let session_manager = coordinator.get_session_manager();
        let storage_path = if session_manager.get_session(session_id).is_some() {
            session_manager
                .require_session_storage_path(session_id)
                .await?
        } else {
            let resolution =
                CoreSessionStorePort::with_path_manager(session_manager.path_manager())
                    .resolve_storage_for_reference(
                        request.workspace_id.as_deref(),
                        request.workspace_path.as_deref().unwrap_or_default(),
                        None,
                        None,
                    )
                    .await
                    .map_err(|error| CheckpointError::InvalidRequest(error.to_string()))?;
            if resolution.is_remote_storage() {
                return Err(CheckpointError::InvalidRequest(
                    "Turn rewind is unsupported for remote workspaces".into(),
                ));
            }
            coordinator.ensure_session_runtime_ownership(
                session_id,
                Some(&resolution.requested_workspace_path),
            )?;
            coordinator
                .restore_session_from_storage_path(&resolution.effective_storage_path, session_id)
                .await?;
            resolution.effective_storage_path
        };
        let maintenance = scheduler
            .begin_session_maintenance_with_policy(
                session_id,
                &storage_path,
                Duration::from_secs(30),
                true,
            )
            .await?;
        let _mutation = session_manager.acquire_session_mutation(session_id).await?;
        session_manager.validate_session_storage_path_binding(session_id, &storage_path)?;
        let workspace = coordinator.local_revert_workspace(session_id).await?;
        coordinator.ensure_session_runtime_ownership(session_id, None)?;
        let workspace_path = workspace.root_path.to_string_lossy();
        if request
            .workspace_id
            .as_ref()
            .is_some_and(|id| *id != workspace.id)
            || request
                .workspace_path
                .as_deref()
                .is_some_and(|path| !same_workspace_path(path, &workspace_path))
        {
            return Err(CheckpointError::InvalidRequest(
                "Requested workspace does not match the session workspace".into(),
            ));
        }

        let persistence = session_manager.persistence_manager();
        #[cfg(feature = "external-sources")]
        persistence
            .assert_native_history_mutation(&storage_path, session_id)
            .await?;
        let current = persistence
            .load_session_revert_state(&storage_path, session_id)
            .await?;
        if current
            .as_ref()
            .is_some_and(|state| state.phase != SessionRevertPhase::Staged)
        {
            return Err(CheckpointError::InvalidRequest(
                "Session has an unfinished revert; reconcile it before rewinding".into(),
            ));
        }
        let turns = persistence
            .load_session_turns(&storage_path, session_id)
            .await?;
        let is_visible = |turn: &crate::service::session::DialogTurnData| {
            current
                .as_ref()
                .is_none_or(|state| turn.turn_index < state.boundary_turn)
        };
        if let Some(expected) = &request.expected_catalog_revision {
            let visible_turns;
            let catalog_turns = if current.is_some() {
                visible_turns = turns
                    .iter()
                    .filter(|turn| is_visible(turn))
                    .cloned()
                    .collect::<Vec<_>>();
                visible_turns.as_slice()
            } else {
                turns.as_slice()
            };
            let catalog = persistence
                .load_session_turn_catalog(
                    &storage_path,
                    session_id,
                    catalog_turns,
                    catalog_turns.len(),
                )
                .await?;
            if *expected != catalog.revision {
                return Err(CheckpointError::InvalidRequest(
                    "Session rewind target is stale".into(),
                ));
            }
        }
        if !turns
            .iter()
            .any(|turn| turn.turn_id == request.target_turn_id && is_visible(turn))
        {
            return Err(CheckpointError::InvalidRequest(
                "Rewind target is not a visible user turn".into(),
            ));
        }
        let Some(SessionRevertTransition::Stage {
            mut state,
            replacement_prompt,
            ..
        }) = resolve_targeted(&turns, &request.target_turn_id, current.as_ref())
        else {
            return Err(CheckpointError::InvalidRequest(
                "Rewind target is not a visible user turn".into(),
            ));
        };
        let boundary = u32::try_from(state.boundary_turn).map_err(|_| {
            CheckpointError::InvalidRequest(
                "Rewind target index exceeds the checkpoint index range".into(),
            )
        })?;
        if let Some(expected) = request.expected_storage_turn_index {
            if expected != boundary {
                return Err(CheckpointError::StaleTarget {
                    expected,
                    actual: boundary,
                });
            }
        }
        let mut retired_turn_ids = maintenance.retired_turn_ids().to_vec();
        retired_turn_ids.extend(
            turns
                .into_iter()
                .filter(|turn| turn.turn_index >= state.boundary_turn)
                .map(|turn| turn.turn_id)
                .filter(|id| !maintenance.retired_turn_ids().contains(id)),
        );

        let mut restore_request = RewindRequest::from_session_request(request);
        restore_request.workspace_id = Some(workspace.id);
        restore_request.workspace_path = Some(workspace_path.into_owned());
        restore_request.expected_storage_turn_index = Some(boundary);
        let service = Arc::clone(self);
        let (restore_request, restored) = tokio::task::spawn_blocking(move || {
            let restored = service.restore_rewind_workspace(&restore_request)?;
            Ok::<_, CheckpointError>((restore_request, restored))
        })
        .await
        .map_err(|error| CheckpointError::Worker(error.to_string()))??;
        let RewindSessionToTurnResult::Completed {
            restored_files,
            undo_snapshot_id,
            ..
        } = restored
        else {
            return Ok(restored);
        };

        // The Git restore (if requested) already happened. Use the legacy commit
        // phase, not its workspace apply phase, so we don't restore files twice.
        state.phase = SessionRevertPhase::Committing;
        let committed = async {
            persistence
                .save_session_revert_state(&storage_path, session_id, &state)
                .await?;
            coordinator
                .commit_session_revert_locked(&storage_path, session_id)
                .await
        }
        .await;
        if committed.is_ok() {
            coordinator
                .emit_event(AgenticEvent::SessionHistoryChanged {
                    session_id: session_id.clone(),
                    settled_turn_id: None,
                })
                .await;
        }
        let service = Arc::clone(self);
        let session_id = session_id.clone();
        tokio::task::spawn_blocking(move || {
            let error = match committed {
                Ok(()) => service
                    .truncate_after_turn(&session_id, boundary)
                    .err()
                    .map(|error| error.to_string()),
                Err(error) => Some(error.to_string()),
            };
            if let Some(error) = error {
                let reason = match &undo_snapshot_id {
                    Some(id) => format!("Rewind could not finish (safety snapshot {id}): {error}"),
                    None => format!("Rewind could not finish: {error}"),
                };
                return service.rewind_recovery(&restore_request, boundary, restored_files, reason);
            }
            RewindSessionToTurnResult::Completed {
                session_id,
                retired_turn_ids,
                restored_files,
                composer: replacement_prompt.map_or(AgentSessionComposerUpdate::Preserve, |text| {
                    AgentSessionComposerUpdate::Replace { text }
                }),
                boundary_storage_turn_index: Some(boundary),
                workspace_checkpoint_truncated: true,
                undo_snapshot_id,
            }
        })
        .await
        .map_err(|error| CheckpointError::Worker(error.to_string()))
    }
}

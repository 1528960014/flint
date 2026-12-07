use super::service::same_workspace_path;
use super::{
    store::validate_session_id, AgentSessionComposerUpdate, CheckpointError, RewindRequest,
    RewindResult, RewindSessionToTurnRequest, RewindSessionToTurnResult, TurnCheckpointService,
};
use crate::agentic::coordination::{ConversationCoordinator, DialogScheduler};
use crate::agentic::events::AgenticEvent;
use crate::agentic::session::revert::{
    resolve_targeted, SessionRevertPhase, SessionRevertTransition,
};
use crate::service::session::CoreSessionStorePort;
use std::sync::Arc;
use std::time::Duration;

impl TurnCheckpointService {
    /// Rewind against the same authoritative session store and mutation boundary as legacy rollback.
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

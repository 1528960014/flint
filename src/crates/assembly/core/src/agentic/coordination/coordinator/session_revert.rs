//! Staged session revert and reconciliation with workspace state.

use super::ConversationCoordinator;
use crate::agentic::session::revert::{
    resolve_redo, resolve_targeted, resolve_undo, SessionRevertPhase, SessionRevertTransition,
};
use crate::service::workspace::WorkspaceKind;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use log::warn;
use openbitfun_runtime_ports::AgentSessionComposerUpdate;
use std::collections::HashSet;
use std::path::Path;

impl ConversationCoordinator {
    pub(crate) async fn local_revert_workspace(
        &self,
        session_id: &str,
    ) -> OpenBitFunResult<crate::service::workspace::WorkspaceInfo> {
        let session = self
            .session_manager
            .get_session(session_id)
            .ok_or_else(|| OpenBitFunError::NotFound(format!("Session not found: {session_id}")))?;
        let id = session.config.workspace_id.as_deref().ok_or_else(|| {
            OpenBitFunError::Validation(format!("Session workspace ID is missing: {session_id}"))
        })?;
        let service = crate::service::workspace::get_global_workspace_service()
            .ok_or_else(|| OpenBitFunError::service("Workspace service is unavailable"))?;
        let workspace = service.require_workspace(id).await?;
        if workspace.workspace_kind == WorkspaceKind::Remote {
            return Err(OpenBitFunError::Validation(
                "Session undo and redo are unavailable for remote workspaces".into(),
            ));
        }
        if !workspace.root_path.is_dir() {
            return Err(OpenBitFunError::Validation(format!(
                "Session workspace directory does not exist: {}",
                workspace.root_path.display()
            )));
        }
        Ok(workspace)
    }

    pub(crate) async fn apply_session_revert_locked(
        &self,
        session_storage_path: &Path,
        session_id: &str,
        undo: bool,
    ) -> OpenBitFunResult<(AgentSessionComposerUpdate, bool, usize)> {
        #[cfg(feature = "external-sources")]
        self.session_manager
            .persistence_manager()
            .assert_native_history_mutation(session_storage_path, session_id)
            .await?;
        let workspace = self.local_revert_workspace(session_id).await?;
        let snapshot_manager =
            crate::service::snapshot::get_or_create_snapshot_manager(&workspace.id, None)
                .await
                .map_err(|error| OpenBitFunError::service(error.to_string()))?;
        let persistence = self.session_manager.persistence_manager();
        let mut current = persistence
            .load_session_revert_state(session_storage_path, session_id)
            .await?;
        if current
            .as_ref()
            .is_some_and(|state| state.phase != SessionRevertPhase::Staged)
        {
            self.reconcile_session_revert_locked(session_storage_path, session_id)
                .await
                .map_err(|error| {
                    OpenBitFunError::OutcomeUnknown(format!(
                        "Session revert could not finish a pending transition: session_id={session_id}, error={error}"
                    ))
                })?;
            current = persistence
                .load_session_revert_state(session_storage_path, session_id)
                .await?;
        }
        let turns = persistence
            .load_session_turns(session_storage_path, session_id)
            .await?;
        let transition = if undo {
            resolve_undo(&turns, current.as_ref())
        } else {
            resolve_redo(&turns, current.as_ref())
        };
        let Some(transition) = transition else {
            return Ok((AgentSessionComposerUpdate::Preserve, false, 0));
        };

        match transition {
            SessionRevertTransition::Stage {
                mut state,
                replacement_prompt,
                hidden_turn_count,
            } => {
                state.phase = SessionRevertPhase::Applying;
                snapshot_manager
                    .prepare_workspace_revert(session_id, &mut state)
                    .await
                    .map_err(|error| OpenBitFunError::service(error.to_string()))?;
                persistence
                    .save_session_revert_state(session_storage_path, session_id, &state)
                    .await?;
                snapshot_manager
                    .apply_workspace_revert(session_id, &state)
                    .await
                    .map_err(|error| {
                        OpenBitFunError::OutcomeUnknown(format!(
                            "Staged Session boundary was persisted but workspace reconciliation failed: session_id={session_id}, error={error}"
                        ))
                    })?;
                self.session_manager
                    .apply_staged_revert_context_locked(
                        session_storage_path,
                        session_id,
                        state.boundary_turn,
                    )
                    .await
                    .map_err(|error| {
                        OpenBitFunError::OutcomeUnknown(format!(
                            "Staged Session boundary and workspace were updated but runtime context reconciliation failed: session_id={session_id}, error={error}"
                        ))
                    })?;
                state.phase = SessionRevertPhase::Staged;
                persistence
                    .save_session_revert_state(session_storage_path, session_id, &state)
                    .await
                    .map_err(|error| {
                        OpenBitFunError::OutcomeUnknown(format!(
                            "Session boundary was applied but its stable phase could not be persisted: session_id={session_id}, error={error}"
                        ))
                    })?;
                let composer = replacement_prompt
                    .map(|text| AgentSessionComposerUpdate::Replace { text })
                    .unwrap_or(AgentSessionComposerUpdate::Preserve);
                Ok((composer, true, hidden_turn_count))
            }
            SessionRevertTransition::Clear { mut previous_state } => {
                previous_state.boundary_turn = previous_state.original_turn_end;
                previous_state.phase = SessionRevertPhase::Clearing;
                persistence
                    .save_session_revert_state(session_storage_path, session_id, &previous_state)
                    .await?;
                snapshot_manager
                    .apply_workspace_revert(session_id, &previous_state)
                    .await
                    .map_err(|error| {
                        OpenBitFunError::OutcomeUnknown(format!(
                            "Session redo may have partially restored the workspace: session_id={session_id}, error={error}"
                        ))
                    })?;
                self.session_manager
                    .apply_staged_revert_context_locked(
                        session_storage_path,
                        session_id,
                        previous_state.original_turn_end,
                    )
                    .await
                    .map_err(|error| {
                        OpenBitFunError::OutcomeUnknown(format!(
                            "Session redo restored the workspace but could not reconcile runtime context: session_id={session_id}, error={error}"
                        ))
                    })?;
                persistence
                    .delete_session_revert_state(session_storage_path, session_id)
                    .await
                    .map_err(|error| {
                        OpenBitFunError::OutcomeUnknown(format!(
                            "Session redo restored history but could not clear its staged marker: session_id={session_id}, error={error}"
                        ))
                    })?;
                if let Err(error) = snapshot_manager
                    .delete_workspace_revert_checkpoint(&previous_state)
                    .await
                {
                    warn!(
                        "Failed to delete cleared Session revert checkpoint: session_id={}, error={}",
                        session_id, error
                    );
                }
                Ok((AgentSessionComposerUpdate::Clear, true, 0))
            }
        }
    }

    pub(crate) async fn apply_targeted_session_revert_locked(
        &self,
        session_storage_path: &Path,
        session_id: &str,
        target_turn_id: &str,
        expected_storage_turn_index: Option<usize>,
        expected_catalog_revision: Option<&str>,
    ) -> OpenBitFunResult<(
        AgentSessionComposerUpdate,
        usize,
        usize,
        Vec<String>,
        Vec<String>,
    )> {
        #[cfg(feature = "external-sources")]
        self.session_manager
            .persistence_manager()
            .assert_native_history_mutation(session_storage_path, session_id)
            .await?;
        let workspace = self.local_revert_workspace(session_id).await?;
        let persistence = self.session_manager.persistence_manager();
        let current = persistence
            .load_session_revert_state(session_storage_path, session_id)
            .await?;
        if current
            .as_ref()
            .is_some_and(|state| state.phase != SessionRevertPhase::Staged)
        {
            return Err(OpenBitFunError::OutcomeUnknown(format!(
                "Session rollback requires reconciliation of an unfinished revert: session_id={session_id}"
            )));
        }
        let turns = persistence
            .load_session_turns(session_storage_path, session_id)
            .await?;
        let visible_turns = current
            .as_ref()
            .map(|state| {
                turns
                    .iter()
                    .filter(|turn| turn.turn_index < state.boundary_turn)
                    .cloned()
                    .collect::<Vec<_>>()
            })
            .unwrap_or_else(|| turns.clone());
        let catalog = persistence
            .load_session_turn_catalog(
                session_storage_path,
                session_id,
                &visible_turns,
                visible_turns.len(),
            )
            .await?;
        if expected_catalog_revision.is_some_and(|revision| revision != catalog.revision) {
            return Err(OpenBitFunError::Validation(format!(
                "Session rollback target is stale: session_id={session_id}"
            )));
        }
        let target = visible_turns
            .iter()
            .find(|turn| turn.turn_id == target_turn_id)
            .ok_or_else(|| {
                OpenBitFunError::NotFound(format!(
                    "Session rollback target was not found: session_id={session_id} turn_id={target_turn_id}"
                ))
            })?;
        if expected_storage_turn_index.is_some_and(|index| index != target.turn_index) {
            return Err(OpenBitFunError::Validation(format!(
                "Session rollback target storage identity is stale: session_id={session_id} turn_id={target_turn_id}"
            )));
        }
        let boundary_turn = target.turn_index;
        let retired_turn_ids = turns
            .iter()
            .filter(|turn| turn.turn_index >= boundary_turn)
            .map(|turn| turn.turn_id.clone())
            .collect();
        let transition = resolve_targeted(&turns, target_turn_id, current.as_ref()).ok_or_else(|| {
            OpenBitFunError::Validation(format!(
                "Session rollback target is not a user Turn: session_id={session_id} turn_id={target_turn_id}"
            ))
        })?;
        let SessionRevertTransition::Stage {
            mut state,
            replacement_prompt,
            hidden_turn_count,
        } = transition
        else {
            unreachable!("targeted rollback always stages a boundary")
        };
        let snapshot_manager =
            crate::service::snapshot::get_or_create_snapshot_manager(&workspace.id, None)
                .await
                .map_err(|error| OpenBitFunError::service(error.to_string()))?;

        state.phase = SessionRevertPhase::Applying;
        snapshot_manager
            .prepare_workspace_revert(session_id, &mut state)
            .await
            .map_err(|error| OpenBitFunError::service(error.to_string()))?;
        persistence
            .save_session_revert_state(session_storage_path, session_id, &state)
            .await?;
        let restored_files = snapshot_manager
            .apply_workspace_revert(session_id, &state)
            .await
            .map_err(|error| {
                OpenBitFunError::OutcomeUnknown(format!(
                    "Session rollback was staged but workspace reconciliation failed: session_id={session_id}, error={error}"
                ))
            })?;
        self.session_manager
            .apply_staged_revert_context_locked(session_storage_path, session_id, boundary_turn)
            .await
            .map_err(|error| {
                OpenBitFunError::OutcomeUnknown(format!(
                    "Session rollback updated the workspace but runtime context reconciliation failed: session_id={session_id}, error={error}"
                ))
            })?;
        state.phase = SessionRevertPhase::Staged;
        persistence
            .save_session_revert_state(session_storage_path, session_id, &state)
            .await?;
        self.commit_session_revert_locked(session_storage_path, session_id)
            .await?;

        Ok((
            replacement_prompt
                .map(|text| AgentSessionComposerUpdate::Replace { text })
                .unwrap_or(AgentSessionComposerUpdate::Preserve),
            hidden_turn_count,
            boundary_turn,
            restored_files
                .into_iter()
                .map(|path| path.to_string_lossy().into_owned())
                .collect(),
            retired_turn_ids,
        ))
    }

    pub(crate) async fn reconcile_session_revert_locked(
        &self,
        session_storage_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<()> {
        let persistence = self.session_manager.persistence_manager();
        let Some(state) = persistence
            .load_session_revert_state(session_storage_path, session_id)
            .await?
        else {
            return Ok(());
        };
        match state.phase {
            SessionRevertPhase::Committing => self
                .commit_session_revert_locked(session_storage_path, session_id)
                .await
                .map_err(|error| {
                    OpenBitFunError::OutcomeUnknown(format!(
                        "Session restore could not finish a pending revert commit: session_id={session_id}, error={error}"
                    ))
                }),
            SessionRevertPhase::Staged => self
                .session_manager
                .apply_staged_revert_context_locked(
                    session_storage_path,
                    session_id,
                    state.boundary_turn,
                )
                .await
                .map_err(|error| {
                    OpenBitFunError::OutcomeUnknown(format!(
                        "Session restore could not reconcile staged runtime context: session_id={session_id}, error={error}"
                    ))
                }),
            SessionRevertPhase::Applying | SessionRevertPhase::Clearing => self
                .reconcile_session_revert_application_locked(
                    session_storage_path,
                    session_id,
                    state,
                )
                .await,
        }
    }

    async fn reconcile_session_revert_application_locked(
        &self,
        session_storage_path: &Path,
        session_id: &str,
        state: crate::agentic::session::revert::SessionRevertState,
    ) -> OpenBitFunResult<()> {
        let persistence = self.session_manager.persistence_manager();
        let workspace = self.local_revert_workspace(session_id).await?;
        let snapshot_manager =
            crate::service::snapshot::get_or_create_snapshot_manager(&workspace.id, None)
                .await
                .map_err(|error| OpenBitFunError::service(error.to_string()))?;
        snapshot_manager
            .apply_workspace_revert(session_id, &state)
            .await
            .map_err(|error| {
                OpenBitFunError::OutcomeUnknown(format!(
                    "Session restore could not reconcile an applying workspace boundary: session_id={session_id}, error={error}"
                ))
            })?;
        self.session_manager
            .apply_staged_revert_context_locked(
                session_storage_path,
                session_id,
                state.boundary_turn,
            )
            .await
            .map_err(|error| {
                OpenBitFunError::OutcomeUnknown(format!(
                    "Session restore reconciled the workspace but not runtime context: session_id={session_id}, error={error}"
                ))
            })?;
        if state.phase == SessionRevertPhase::Clearing {
            persistence
                .delete_session_revert_state(session_storage_path, session_id)
                .await?;
            if let Err(error) = snapshot_manager
                .delete_workspace_revert_checkpoint(&state)
                .await
            {
                warn!(
                    "Failed to delete recovered Session revert checkpoint: session_id={}, error={}",
                    session_id, error
                );
            }
        } else {
            let mut staged = state;
            staged.phase = SessionRevertPhase::Staged;
            persistence
                .save_session_revert_state(session_storage_path, session_id, &staged)
                .await?;
        }
        Ok(())
    }

    pub(crate) async fn commit_session_revert_locked(
        &self,
        session_storage_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<()> {
        let persistence = self.session_manager.persistence_manager();
        let Some(mut state) = persistence
            .load_session_revert_state(session_storage_path, session_id)
            .await?
        else {
            return Ok(());
        };
        if matches!(
            state.phase,
            SessionRevertPhase::Applying | SessionRevertPhase::Clearing
        ) {
            self.reconcile_session_revert_application_locked(
                session_storage_path,
                session_id,
                state.clone(),
            )
            .await?;
            let Some(reconciled) = persistence
                .load_session_revert_state(session_storage_path, session_id)
                .await?
            else {
                return Ok(());
            };
            state = reconciled;
        }
        let workspace = self.local_revert_workspace(session_id).await?;
        let workspace_path = workspace.root_path.clone();
        let snapshot_manager =
            crate::service::snapshot::get_or_create_snapshot_manager(&workspace.id, None)
                .await
                .map_err(|error| OpenBitFunError::service(error.to_string()))?;
        if state.phase == SessionRevertPhase::Staged {
            state.phase = SessionRevertPhase::Committing;
            persistence
                .save_session_revert_state(session_storage_path, session_id, &state)
                .await?;
        }
        let discarded_parent_turn_ids = persistence
            .load_session_turns(session_storage_path, session_id)
            .await?
            .into_iter()
            .filter(|turn| turn.turn_index >= state.boundary_turn)
            .map(|turn| turn.turn_id)
            .collect::<HashSet<_>>();
        if !discarded_parent_turn_ids.is_empty() {
            Box::pin(self.delete_hidden_subagent_sessions_for_parent_turns(
                &workspace_path,
                session_id,
                &discarded_parent_turn_ids,
            ))
            .await?;
        }
        self.session_manager
            .commit_staged_revert_context_locked(
                session_storage_path,
                session_id,
                state.boundary_turn,
            )
            .await?;
        snapshot_manager
            .commit_workspace_revert(session_id, &state)
            .await
            .map_err(|error| OpenBitFunError::service(error.to_string()))?;
        persistence
            .delete_session_revert_state(session_storage_path, session_id)
            .await
    }

    pub(super) async fn commit_session_revert_before_persisted_turn_locked(
        &self,
        session_id: &str,
        operation: &str,
    ) -> OpenBitFunResult<()> {
        let Some(session_storage_path) = self
            .session_manager
            .effective_session_storage_path(session_id)
            .await
        else {
            return Ok(());
        };
        if self
            .session_manager
            .persistence_manager()
            .load_session_revert_state(&session_storage_path, session_id)
            .await?
            .is_none()
        {
            return Ok(());
        }
        self.commit_session_revert_locked(&session_storage_path, session_id)
            .await
            .map_err(|error| {
                OpenBitFunError::OutcomeUnknown(format!(
                    "{operation} was not admitted because the staged Session suffix could not be committed safely: session_id={session_id}, error={error}"
                ))
            })
    }

    /// Commit an existing staged boundary before the scheduler admits a new
    /// user Turn. The scheduler's per-Session operation lock must already be held.
    pub(crate) async fn commit_session_revert_before_submission(
        &self,
        session_id: &str,
    ) -> OpenBitFunResult<()> {
        let _mutation_guard = self
            .session_manager
            .acquire_session_mutation(session_id)
            .await?;
        self.commit_session_revert_before_persisted_turn_locked(session_id, "A new Turn")
            .await
    }
}

//! Persisted turn history projection for relay observers.

use super::ConversationCoordinator;
use crate::agentic::core::SessionState;
use crate::agentic::session::revert::SessionRevertPhase;
use crate::agentic::session::SessionManager;
use crate::service::session::{DialogTurnData, TurnStatus};
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use log::debug;
use std::path::Path;
use tokio::time::{timeout, Duration};

/// How long an observer read waits for the Session's mutation lease before it
/// projects persisted records without one. Kept small: the lease owner may be a
/// Turn that is itself waiting for the reader's answer.
pub(super) const RELAY_HISTORY_OBSERVER_LEASE_WAIT: Duration = Duration::from_millis(1500);

impl ConversationCoordinator {
    async fn prepare_persisted_session_read_locked(
        &self,
        session_storage_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<()> {
        openbitfun_core_types::validate_session_id(session_id)
            .map_err(OpenBitFunError::Validation)?;
        self.session_manager
            .validate_session_storage_path_binding(session_id, session_storage_path)?;
        if let Some(state) = self
            .session_manager
            .persistence_manager()
            .load_session_revert_state(session_storage_path, session_id)
            .await?
        {
            if state.phase != SessionRevertPhase::Staged {
                if self.session_manager.get_session(session_id).is_none() {
                    return Err(OpenBitFunError::OutcomeUnknown(format!(
                        "Session history is unavailable until the unfinished undo transition is restored: session_id={session_id}"
                    )));
                }
                self.reconcile_session_revert_locked(session_storage_path, session_id)
                    .await?;
            }
        }
        Ok(())
    }

    /// Read the product-visible persisted Turn history through Core's
    /// per-Session mutation owner. Persistence supplies a writer lease when
    /// this process can take it; observer reads still succeed when another
    /// process already holds that lease. This keyed guard supplies the
    /// missing in-process ordering against undo, redo, commit, and external
    /// history imports.
    pub async fn load_visible_persisted_session_turns(
        &self,
        session_storage_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<Vec<DialogTurnData>> {
        let _mutation = self
            .session_manager
            .acquire_session_mutation(session_id)
            .await?;
        self.prepare_persisted_session_read_locked(session_storage_path, session_id)
            .await?;
        self.session_manager
            .persistence_manager()
            .load_visible_session_turns(session_storage_path, session_id)
            .await
    }

    /// Read stable persisted identities plus already-completed runtime message
    /// blocks under the same history mutation boundary. Streaming token buffers
    /// are not copied; semantic messages enter context at block boundaries.
    ///
    /// This is an observer read for host streams. It must return persisted
    /// visible history even when another client process already holds the
    /// exclusive Session writer. In-progress overlay is applied only when
    /// this process already has the Session loaded.
    pub async fn load_relay_session_turns(
        &self,
        storage: &Path,
        session_id: &str,
        turn_id: Option<&str>,
    ) -> OpenBitFunResult<Vec<DialogTurnData>> {
        self.load_relay_session_selection(storage, session_id, turn_id, None)
            .await
            .map(|page| page.0)
    }

    pub async fn load_relay_history_turn(
        &self,
        storage: &Path,
        session_id: &str,
        before: Option<usize>,
    ) -> OpenBitFunResult<(Vec<DialogTurnData>, Option<usize>)> {
        self.load_relay_session_selection(storage, session_id, None, Some(before))
            .await
    }

    fn relay_history_writer_busy(session_id: &str) -> OpenBitFunError {
        OpenBitFunError::OutcomeUnknown(format!(
            "Session history is unavailable while its writer changes the undo state: session_id={session_id}"
        ))
    }

    async fn load_relay_session_selection(
        &self,
        storage: &Path,
        session_id: &str,
        turn_id: Option<&str>,
        history: Option<Option<usize>>,
    ) -> OpenBitFunResult<(Vec<DialogTurnData>, Option<usize>)> {
        // A temporary child owns canonical turn data in memory throughout its
        // lifetime. Live updates and history replay must select from that same source.
        if let Some((mut turns, next)) =
            self.session_manager
                .with_transient_session_turns(session_id, |turns| {
                    if let Some(before) = history {
                        let ceiling = before.unwrap_or(usize::MAX);
                        let end = turns.partition_point(|turn| turn.turn_index < ceiling);
                        let Some((turn, older)) = turns[..end].split_last() else {
                            return (Vec::new(), None);
                        };
                        (
                            vec![turn.clone()],
                            (!older.is_empty()).then_some(turn.turn_index),
                        )
                    } else if let Some(id) = turn_id {
                        let found = turns.iter().rev().find(|turn| turn.turn_id == id);
                        (found.cloned().into_iter().collect(), None)
                    } else {
                        (turns.to_vec(), None)
                    }
                })
        {
            self.session_manager
                .validate_session_storage_path_binding(session_id, storage)?;
            self.project_relay_turns(session_id, turn_id, &mut turns)
                .await?;
            return Ok((turns, next));
        }
        #[cfg(feature = "external-sources")]
        self.session_manager
            .persistence_manager()
            .assert_relay_history_supported(storage, session_id)
            .await?;
        // A reader here observes persisted history; it is not the Session's
        // writer. Its owning Turn holds the mutation lease for the Turn's whole
        // life, so an unbounded acquire would make a controller's first read
        // depend on that Turn finishing. A Turn blocked on an unanswered
        // question would then block the very read that lets a controller answer
        // it. Wait briefly for the consistent window, then fall back to the
        // persisted records so a reader is never parked behind live execution.
        let mutation = match timeout(
            RELAY_HISTORY_OBSERVER_LEASE_WAIT,
            self.session_manager.acquire_session_mutation(session_id),
        )
        .await
        {
            Ok(lease) => Some(lease?),
            Err(_) => None,
        };
        let revert_fence = if mutation.is_some() {
            self.prepare_persisted_session_read_locked(storage, session_id)
                .await?;
            None
        } else {
            openbitfun_core_types::validate_session_id(session_id)
                .map_err(OpenBitFunError::Validation)?;
            self.session_manager
                .validate_session_storage_path_binding(session_id, storage)?;
            let state = self
                .session_manager
                .persistence_manager()
                .load_session_revert_state(storage, session_id)
                .await?;
            // Without the lease an unfinished undo transition cannot be
            // reconciled. Report that instead of projecting records that the
            // transition is about to replace.
            if state
                .as_ref()
                .is_some_and(|state| state.phase != SessionRevertPhase::Staged)
            {
                return Err(Self::relay_history_writer_busy(session_id));
            }
            Some(state)
        };
        let _mutation = mutation;

        // Persisted InProgress is not proof of a live executor after restart.
        // A loaded owner supplies runtime state; for an unloaded session an
        // exclusive writer lease proves that no other process is executing it.
        // Never infer interruption merely from absence in this process.
        let loaded = self.session_manager.get_session(session_id);
        let observer_lease = if loaded.is_none() {
            match self
                .session_manager
                .persistence_manager()
                .lock_session_writes(storage, session_id)
            {
                Ok(lease) => Some(lease),
                Err(OpenBitFunError::SessionInUse { .. }) => None,
                Err(error) => return Err(error),
            }
        } else {
            None
        };
        let execution_absent = loaded.as_ref().is_some_and(|session| {
            matches!(
                session.state,
                SessionState::Idle | SessionState::Error { .. }
            )
        }) || observer_lease.is_some();

        let (mut turns, next, read_mode) = if let Some(before) = history {
            let (turns, next) = self
                .session_manager
                .persistence_manager()
                .load_visible_history_turn(storage, session_id, before)
                .await?;
            (turns, next, "history")
        } else if let Some(turn_id) = turn_id {
            if let Some(turn) = self
                .session_manager
                .persistence_manager()
                .load_visible_session_turn(storage, session_id, turn_id)
                .await?
            {
                (vec![turn], None, "catalog")
            } else {
                let mut turns = self
                    .session_manager
                    .persistence_manager()
                    .load_visible_session_turns(storage, session_id)
                    .await?;
                turns.retain(|turn| turn.turn_id == turn_id);
                (turns, None, "full-fallback")
            }
        } else {
            (
                self.session_manager
                    .persistence_manager()
                    .load_visible_session_turns(storage, session_id)
                    .await?,
                None,
                "full",
            )
        };
        // A lease-less read is only consistent if no undo transition started
        // or finished while it ran; otherwise it may mix both versions.
        if let Some(before) = revert_fence {
            let after = self
                .session_manager
                .persistence_manager()
                .load_session_revert_state(storage, session_id)
                .await?;
            if after != before {
                return Err(Self::relay_history_writer_busy(session_id));
            }
        }
        debug!(
            "Loaded relay session turns: session_id={} requested_turn_id={} read_mode={} turn_count={}",
            session_id,
            turn_id.unwrap_or("<all>"),
            read_mode,
            turns.len()
        );
        if execution_absent {
            for turn in &mut turns {
                if turn.status != TurnStatus::InProgress {
                    continue;
                }
                // Observer projection only: retain the original history and
                // recovery checkpoints on disk. Terminal records stay intact.
                turn.status = TurnStatus::Cancelled;
                turn.finish_reason = Some("interrupted".to_string());
                turn.error = Some(
                    "Execution interrupted: the owning runtime is no longer running".to_string(),
                );
                for round in &mut turn.model_rounds {
                    if matches!(round.status.as_str(), "inprogress" | "running" | "active") {
                        round.status = "cancelled".to_string();
                    }
                    for item in &mut round.tool_items {
                        if item.tool_result.is_none()
                            && !matches!(
                                item.status.as_deref(),
                                Some(
                                    "completed"
                                        | "failed"
                                        | "error"
                                        | "cancelled"
                                        | "rejected"
                                        | "superseded"
                                        | "retry_superseded"
                                )
                            )
                        {
                            item.status = Some("cancelled".to_string());
                        }
                    }
                    for item in &mut round.text_items {
                        item.is_streaming = false;
                    }
                    for item in &mut round.thinking_items {
                        item.is_streaming = false;
                    }
                }
            }
        }
        self.project_relay_turns(session_id, turn_id, &mut turns)
            .await?;
        Ok((turns, next))
    }

    async fn project_relay_turns(
        &self,
        session_id: &str,
        turn_id: Option<&str>,
        turns: &mut [DialogTurnData],
    ) -> OpenBitFunResult<()> {
        if let Some(id) = turn_id.filter(|_| turns.is_empty()) {
            return Err(OpenBitFunError::NotFound(format!(
                "Session turn unavailable: {id}"
            )));
        }
        let context = if turns
            .iter()
            .any(|turn| turn.status == TurnStatus::InProgress)
        {
            self.session_manager
                .get_context_messages(session_id)
                .await?
        } else {
            Vec::new()
        };
        for turn in turns {
            if turn.status == TurnStatus::InProgress {
                let messages: Vec<_> = context
                    .iter()
                    .filter(|message| {
                        message.metadata.turn_id.as_deref() == Some(turn.turn_id.as_str())
                    })
                    .cloned()
                    .collect();
                let id = turn.turn_id.clone();
                let timestamp = turn.start_time;
                SessionManager::append_generation_rounds(turn, &id, &messages, timestamp);
            }
        }
        Ok(())
    }

    /// Export a transcript while retaining the same Session history boundary
    /// from marker admission through artifact generation.
    pub async fn export_visible_persisted_session_transcript(
        &self,
        session_storage_path: &Path,
        session_id: &str,
        options: &crate::service::session::SessionTranscriptExportOptions,
    ) -> OpenBitFunResult<crate::service::session::SessionTranscriptExport> {
        let _mutation = self
            .session_manager
            .acquire_session_mutation(session_id)
            .await?;
        self.prepare_persisted_session_read_locked(session_storage_path, session_id)
            .await?;
        self.session_manager
            .persistence_manager()
            .export_session_transcript(session_storage_path, session_id, options)
            .await
    }
}

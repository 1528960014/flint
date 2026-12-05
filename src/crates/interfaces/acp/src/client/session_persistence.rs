use std::path::Path;
use std::sync::Arc;

use openbitfun_core::agentic::persistence::PersistenceManager;
use openbitfun_core::infrastructure::PathManager;
use openbitfun_core::service::session::{
    naming::{clear_default_title, is_default_title},
    DialogTurnData, SessionMetadata, SessionTurnCatalog, SESSION_PROVIDER_ACP,
    SESSION_PROVIDER_METADATA_KEY,
};
use openbitfun_core::util::errors::{OpenBitFunError, OpenBitFunResult};
use openbitfun_core_types::SessionExecutionTarget;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

// Persistence reads these back to tell an externally projected Session from a
// Runtime-owned one, so both sides share one definition. It reaches this crate
// through the Session module it already reads metadata types from, because the
// ACP client owns no direct dependency on the core contracts.
pub(super) const CUSTOM_METADATA_PROVIDER_KEY: &str = SESSION_PROVIDER_METADATA_KEY;
pub(super) const CUSTOM_METADATA_PROVIDER_VALUE: &str = SESSION_PROVIDER_ACP;
pub(super) const CUSTOM_METADATA_CLIENT_ID_KEY: &str = "acpClientId";
pub(super) const CUSTOM_METADATA_REMOTE_SESSION_ID_KEY: &str = "acpRemoteSessionId";
const RESTORE_REQUIRED_KEY: &str = "acpRestoreRequired";
pub(super) const PENDING_TURN_KEY: &str = "acpPendingTurn";
const REPAIR_ATTEMPT_KEY: &str = "acpHistoryRepairAttempt";
pub(super) const UNSENT_FINISH_REASON: &str = "acp_not_sent";
pub(super) const CUSTOM_METADATA_RESUME_STRATEGY_KEY: &str = "acpResumeStrategy";
pub(super) const CUSTOM_METADATA_LAST_RESUME_ERROR_KEY: &str = "acpLastResumeError";
pub(super) const CUSTOM_METADATA_PROFILE_DIR_KEY: &str = "acpProfileDir";
pub(super) const CUSTOM_METADATA_DEFAULT_MODEL_ID_KEY: &str = "acpDefaultModelId";
pub(super) const CUSTOM_METADATA_DEFAULT_REASONING_PRESET_KEY: &str = "acpDefaultReasoningPreset";
pub(super) const CUSTOM_METADATA_ANTIGRAVITY_ACCOUNT_ID_KEY: &str = "acpAntigravityAccountId";
pub(super) const CUSTOM_METADATA_SEED_HISTORY_CONTEXT_PENDING_KEY: &str =
    "acpSeedHistoryContextPending";

pub(super) fn read_launch_overrides(
    custom: &Value,
) -> (Option<String>, Option<String>, Option<String>, Option<String>) {
    let read_opt = |key: &str| {
        custom
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(ToOwned::to_owned)
    };
    (
        read_opt(CUSTOM_METADATA_PROFILE_DIR_KEY),
        read_opt(CUSTOM_METADATA_DEFAULT_MODEL_ID_KEY),
        read_opt(CUSTOM_METADATA_DEFAULT_REASONING_PRESET_KEY),
        read_opt(CUSTOM_METADATA_ANTIGRAVITY_ACCOUNT_ID_KEY),
    )
}

pub(super) fn read_thought_level_from_custom_metadata(custom: &Value) -> Option<String> {
    custom
        .get("acpSessionOptions")
        .and_then(|opts| opts.get("configOptions"))
        .and_then(Value::as_array)
        .and_then(|options| {
            options.iter().find_map(|opt| {
                let id = opt.get("id").and_then(Value::as_str).unwrap_or_default();
                let category = opt
                    .get("category")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if id == "thought_level" || category == "thought_level" {
                    opt.get("currentValue")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|v| !v.is_empty())
                        .map(ToOwned::to_owned)
                } else {
                    None
                }
            })
        })
        .or_else(|| {
            custom
                .get(CUSTOM_METADATA_DEFAULT_REASONING_PRESET_KEY)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(ToOwned::to_owned)
        })
}

pub(super) fn read_seed_history_context_pending(custom: &Value) -> bool {
    custom
        .get(CUSTOM_METADATA_SEED_HISTORY_CONTEXT_PENDING_KEY)
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateAcpFlowSessionRecordResponse {
    pub session_id: String,
    pub session_name: String,
    pub agent_type: String,
}

#[derive(Debug, Default)]
pub struct AcpFlowSessionBinding {
    pub project_workspace_id: Option<String>,
    pub project_workspace_path: Option<String>,
    pub execution_target: Option<SessionExecutionTarget>,
}

pub(super) struct AcpSessionPersistence {
    pub(super) manager: PersistenceManager,
}

impl AcpSessionPersistence {
    pub(super) fn new(path_manager: Arc<PathManager>) -> OpenBitFunResult<Self> {
        Ok(Self {
            manager: PersistenceManager::new(path_manager)?,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn create_flow_session_record(
        &self,
        session_storage_path: &Path,
        workspace_id: &str,
        workspace_path: &str,
        client_id: &str,
        reserved_session_id: Option<&str>,
        session_name: Option<String>,
        profile_dir: Option<&str>,
        model_id: Option<&str>,
        binding: AcpFlowSessionBinding,
    ) -> OpenBitFunResult<CreateAcpFlowSessionRecordResponse> {
        let session_id = reserved_session_id.map_or_else(
            || format!("acp_{client_id}_{}", uuid::Uuid::new_v4()),
            str::to_owned,
        );
        let agent_type = format!("acp:{}", client_id);
        let session_name = session_name
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| format!("{} ACP", client_id));

        let mut metadata = SessionMetadata::new(
            session_id.clone(),
            session_name.clone(),
            agent_type.clone(),
            "primary".to_string(),
        );
        metadata.workspace_id = Some(workspace_id.to_string());
        metadata.workspace_path = Some(workspace_path.to_string());
        metadata.project_workspace_id = binding.project_workspace_id;
        metadata.project_workspace_path = binding.project_workspace_path;
        metadata.execution_target = binding.execution_target;
        let mut custom = serde_json::Map::from_iter([
            ("kind".to_string(), json!("normal")),
            (
                CUSTOM_METADATA_PROVIDER_KEY.to_string(),
                json!(CUSTOM_METADATA_PROVIDER_VALUE),
            ),
            (CUSTOM_METADATA_CLIENT_ID_KEY.to_string(), json!(client_id)),
            (
                CUSTOM_METADATA_REMOTE_SESSION_ID_KEY.to_string(),
                Value::Null,
            ),
            (CUSTOM_METADATA_RESUME_STRATEGY_KEY.to_string(), Value::Null),
            (
                CUSTOM_METADATA_LAST_RESUME_ERROR_KEY.to_string(),
                Value::Null,
            ),
        ]);
        if let Some(dir) = profile_dir.map(str::trim).filter(|v| !v.is_empty()) {
            custom.insert(CUSTOM_METADATA_PROFILE_DIR_KEY.to_string(), json!(dir));
        }
        if let Some(model) = model_id.map(str::trim).filter(|v| !v.is_empty()) {
            custom.insert(
                CUSTOM_METADATA_DEFAULT_MODEL_ID_KEY.to_string(),
                json!(model),
            );
        }
        metadata.custom_metadata = Some(Value::Object(custom));

        if !self
            .manager
            .create_session_metadata_if_absent(session_storage_path, &metadata)
            .await?
        {
            return Err(OpenBitFunError::Validation(format!(
                "ACP flow session ID already exists: {}",
                session_id
            )));
        }

        Ok(CreateAcpFlowSessionRecordResponse {
            session_id,
            session_name,
            agent_type,
        })
    }

    pub(super) async fn delete_flow_session_record(
        &self,
        session_storage_path: &Path,
        openbitfun_session_id: &str,
    ) -> OpenBitFunResult<()> {
        self.manager
            .delete_session(session_storage_path, openbitfun_session_id)
            .await
    }

    pub(super) async fn prepare_dialog_turn(
        &self,
        path: &Path,
        session: &str,
        turn: &str,
        client: &str,
        input: &str,
        original_input: &str,
        user_metadata: Option<Value>,
    ) -> OpenBitFunResult<Option<(DialogTurnData, bool)>> {
        let record = self
            .manager
            .load_session_metadata(path, session)
            .await?
            .ok_or_else(|| {
                OpenBitFunError::NotFound(format!("ACP session record not found: {session}"))
            })?;
        let catalog = self
            .manager
            .load_session_turn_catalog(path, session, &[], record.turn_count)
            .await?;
        let first_owned = record
            .custom_metadata
            .as_ref()
            .and_then(|v| v.get("acpRuntimeFromTurn"))
            .and_then(Value::as_u64);
        let (index, existing) = self
            .free_turn_position(path, session, &catalog, turn)
            .await?;
        if existing {
            let previous = self
                .manager
                .load_dialog_turn(path, session, index)
                .await?
                .ok_or_else(|| {
                    OpenBitFunError::NotFound(format!("ACP turn record not found: {turn}"))
                })?;
            if previous.user_message.content != original_input {
                return Err(OpenBitFunError::validation(
                    "ACP turn id was already used with different input",
                ));
            }
            if first_owned.is_some_and(|first| index as u64 >= first)
                || previous.status != openbitfun_core::service::session::TurnStatus::InProgress
            {
                return Ok(None);
            }
        }
        let mut user_metadata = user_metadata;
        if input != original_input {
            let mut fields = match user_metadata.take() {
                Some(Value::Object(fields)) => fields,
                _ => serde_json::Map::new(),
            };
            fields.insert(super::transcript::PROMPT_TEXT_KEY.into(), input.into());
            user_metadata = Some(fields.into());
        }
        let data = super::transcript::start_turn(
            session,
            turn,
            index,
            client,
            original_input,
            user_metadata,
        );
        // A replay may append older turns. Accept the input durably now and
        // assign its final disk position after the agent restores the prefix.
        let pending = Self::has_history_gap(&record);
        let image_only = original_input.trim().is_empty()
            && data
                .user_message
                .metadata
                .as_ref()
                .and_then(|value| value.get("images"))
                .and_then(Value::as_array)
                .is_some_and(|images| !images.is_empty());
        if first_owned.is_none()
            || pending
            || (index == 0 && image_only && is_default_title(&record))
        {
            self.update_binding(path, session, true, |metadata| {
                if index == 0 && image_only && is_default_title(metadata) {
                    metadata.session_name = "[Image]".into();
                    clear_default_title(metadata, false);
                }
                let fields = custom_fields(metadata);
                fields.entry("acpRuntimeFromTurn").or_insert(json!(index));
                if pending {
                    fields.insert(PENDING_TURN_KEY.into(), serde_json::to_value(&data)?);
                    fields.insert("acpHistoryGap".into(), true.into());
                }
                Ok(())
            })
            .await?;
        }
        if !pending {
            self.manager.save_dialog_turn(path, &data).await?;
        }
        Ok(Some((data, pending)))
    }

    /// A crash after the turn write and before clearing the receipt reuses the same index.
    pub(super) async fn place_pending_turn(
        &self,
        path: &Path,
        data: &mut DialogTurnData,
    ) -> OpenBitFunResult<()> {
        let session = &data.session_id;
        let record = self
            .manager
            .load_session_metadata(path, session)
            .await?
            .ok_or_else(|| {
                OpenBitFunError::NotFound(format!("ACP session record not found: {session}"))
            })?;
        let catalog = self
            .manager
            .load_session_turn_catalog(path, session, &[], record.turn_count)
            .await?;
        data.turn_index = self
            .free_turn_position(path, session, &catalog, &data.turn_id)
            .await?
            .0;
        if data.status != openbitfun_core::service::session::TurnStatus::InProgress {
            data.finish_reason = Some(UNSENT_FINISH_REASON.into());
        }
        self.commit_dialog_turn(path, data).await?;
        self.update_binding(path, session, true, |metadata| {
            custom_fields(metadata).remove(PENDING_TURN_KEY);
            Ok(())
        })
        .await
    }

    /// The catalog is truncated to the metadata turn count, which can lag behind
    /// the turn files after an interrupted write. Place a new turn after every
    /// stored file so it never takes a position that holds a different turn, and
    /// recognize a file that already stores this same turn.
    pub(super) async fn free_turn_position(
        &self,
        path: &Path,
        session: &str,
        catalog: &SessionTurnCatalog,
        turn_id: &str,
    ) -> OpenBitFunResult<(usize, bool)> {
        let (next, existing) = turn_position(catalog, turn_id);
        if existing {
            return Ok((next, true));
        }
        // A derived catalog entry without a turn id is a placeholder for a file it
        // has not read yet, and the retried turn can be any of them. Read those
        // files once and fold them back into the catalog, so the next lookup is
        // served by the complete catalog.
        let mut found = None;
        let mut read = Vec::new();
        for entry in catalog
            .entries
            .iter()
            .filter(|entry| entry.turn_id.is_none())
        {
            if let Some(stored) = self
                .manager
                .load_dialog_turn(path, session, entry.storage_turn_index)
                .await?
            {
                if stored.turn_id == turn_id {
                    found = Some(entry.storage_turn_index);
                }
                read.push(stored);
            }
        }
        if !read.is_empty() {
            if let Err(error) = self
                .manager
                .load_session_turn_catalog(path, session, &read, catalog.entries.len())
                .await
            {
                log::warn!(
                    "Failed to refresh the derived ACP turn catalog: session_id={session} error={error}"
                );
            }
        }
        if let Some(index) = found {
            return Ok((index, true));
        }
        let Some(stored_max) = self.manager.max_stored_turn_index(path, session).await? else {
            return Ok((next, false));
        };
        // Normally the catalog already covers every file and this range is empty.
        for index in next..=stored_max {
            if let Some(stored) = self.manager.load_dialog_turn(path, session, index).await? {
                if stored.turn_id == turn_id {
                    return Ok((index, true));
                }
            }
        }
        Ok((next.max(stored_max + 1), false))
    }

    /// First position after every stored turn file, at or after `from`.
    pub(super) async fn next_free_index(
        &self,
        path: &Path,
        session: &str,
        from: usize,
    ) -> OpenBitFunResult<usize> {
        Ok(self
            .manager
            .max_stored_turn_index(path, session)
            .await?
            .map_or(from, |stored_max| from.max(stored_max + 1)))
    }

    pub(super) async fn commit_dialog_turn(
        &self,
        path: &Path,
        data: &openbitfun_core::service::session::DialogTurnData,
    ) -> OpenBitFunResult<()> {
        if matches!(
            data.finish_reason.as_deref(),
            Some("acp_outcome_unknown" | "interrupted_by_restart")
        ) {
            self.update_binding(path, &data.session_id, true, |metadata| {
                custom_fields(metadata).insert("acpHistoryGap".into(), Value::Bool(true));
                Ok(())
            })
            .await?;
        }
        self.manager.save_dialog_turn(path, data).await
    }

    pub(super) fn has_history_gap(record: &SessionMetadata) -> bool {
        let custom = record.custom_metadata.as_ref().unwrap_or(&Value::Null);
        custom["acpHistoryGap"] == true
            || (record.turn_count == 0
                && (record.message_count > 0 || record.last_turn.is_some())
                && read_remote_binding(custom).0.is_some())
    }

    pub(super) async fn history_repaired(
        &self,
        path: &Path,
        session: &str,
    ) -> OpenBitFunResult<()> {
        self.update_binding(path, session, false, |metadata| {
            let fields = custom_fields(metadata);
            fields.remove("acpHistoryGap");
            fields.remove(REPAIR_ATTEMPT_KEY);
            Ok(())
        })
        .await
    }

    /// A replay that could not repair the gap would fail the same way again while
    /// the local history and the agent session stay the same. Remember the local
    /// state it was tried against so only a change retries the full replay.
    pub(super) fn repair_already_attempted(record: &SessionMetadata) -> bool {
        record
            .custom_metadata
            .as_ref()
            .and_then(|custom| custom.get(REPAIR_ATTEMPT_KEY))
            .and_then(Value::as_str)
            .is_some_and(|attempted| attempted == repair_fingerprint(record))
    }

    pub(super) async fn record_repair_attempt(
        &self,
        path: &Path,
        session: &str,
    ) -> OpenBitFunResult<()> {
        self.update_binding(path, session, false, |metadata| {
            let fingerprint = repair_fingerprint(metadata);
            custom_fields(metadata).insert(REPAIR_ATTEMPT_KEY.into(), fingerprint.into());
            Ok(())
        })
        .await
    }

    pub(super) async fn saved_options(
        &self,
        path: &Path,
        session: &str,
    ) -> OpenBitFunResult<super::AcpSessionOptions> {
        let metadata = self.manager.load_session_metadata(path, session).await?;
        let mut options = super::AcpSessionOptions::before_first_snapshot();
        if let Some(record) = metadata {
            if let Some(saved) = record
                .custom_metadata
                .as_ref()
                .and_then(|v| v.get("acpSessionOptions"))
            {
                options = serde_json::from_value(saved.clone())
                    .map_err(|error| OpenBitFunError::Deserialization(error.to_string()))?;
            }
            if options.current_model_id.is_none()
                && !record.model_name.is_empty()
                && record.model_name != "primary"
            {
                options.current_model_id = Some(record.model_name);
            }
        }
        Ok(options)
    }

    pub(super) async fn save_options(
        &self,
        path: &Path,
        session: &str,
        options: &super::AcpSessionOptions,
    ) -> OpenBitFunResult<()> {
        let snapshot = serde_json::to_value(options)
            .map_err(|err| OpenBitFunError::service(err.to_string()))?;
        self.update_binding(path, session, false, |metadata| {
            if let Some(model_id) = &options.current_model_id {
                metadata.model_name.clone_from(model_id);
            }
            custom_fields(metadata).insert("acpSessionOptions".into(), snapshot);
            Ok(())
        })
        .await
    }

    #[cfg(test)]
    pub(super) async fn remote_session_binding(
        &self,
        session_storage_path: &Path,
        openbitfun_session_id: &str,
    ) -> OpenBitFunResult<(Option<String>, bool)> {
        let Some(metadata) = self
            .manager
            .load_session_metadata(session_storage_path, openbitfun_session_id)
            .await?
        else {
            return Ok((None, false));
        };

        Ok(read_remote_binding(
            metadata.custom_metadata.as_ref().unwrap_or(&Value::Null),
        ))
    }

    pub(super) async fn require_restore(
        &self,
        session_storage_path: &Path,
        openbitfun_session_id: &str,
        remote_session_id: &str,
    ) -> OpenBitFunResult<()> {
        self.update_binding(
            session_storage_path,
            openbitfun_session_id,
            true,
            |metadata| {
                let custom = custom_fields(metadata);
                write_remote_binding(custom, remote_session_id, true);
                metadata.touch();
                Ok(())
            },
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn update_remote_session_state(
        &self,
        session_storage_path: &Path,
        openbitfun_session_id: &str,
        remote_session_id: &str,
        resume_strategy: &str,
        last_resume_error: Option<String>,
        antigravity_account_id: Option<&str>,
        seed_history_context_pending: Option<bool>,
        require_record: bool,
    ) -> OpenBitFunResult<()> {
        self.update_binding(
            session_storage_path,
            openbitfun_session_id,
            require_record,
            |metadata| {
                let custom = custom_fields(metadata);
                custom.insert(
                    CUSTOM_METADATA_PROVIDER_KEY.into(),
                    json!(CUSTOM_METADATA_PROVIDER_VALUE),
                );
                write_remote_binding(custom, remote_session_id, false);
                custom.insert(
                    CUSTOM_METADATA_RESUME_STRATEGY_KEY.into(),
                    json!(resume_strategy),
                );
                custom.insert(
                    CUSTOM_METADATA_LAST_RESUME_ERROR_KEY.into(),
                    last_resume_error.map(Value::String).unwrap_or(Value::Null),
                );
                if let Some(account_id) = antigravity_account_id
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                {
                    custom.insert(
                        CUSTOM_METADATA_ANTIGRAVITY_ACCOUNT_ID_KEY.into(),
                        json!(account_id),
                    );
                }
                if let Some(pending) = seed_history_context_pending {
                    if pending {
                        custom.insert(
                            CUSTOM_METADATA_SEED_HISTORY_CONTEXT_PENDING_KEY.into(),
                            json!(true),
                        );
                    } else {
                        custom.remove(CUSTOM_METADATA_SEED_HISTORY_CONTEXT_PENDING_KEY);
                    }
                }
                metadata.touch();
                Ok(())
            },
        )
        .await
    }

    pub(super) async fn build_pending_history_seed_context(
        &self,
        session_storage_path: &Path,
        openbitfun_session_id: &str,
    ) -> OpenBitFunResult<Option<String>> {
        let Some(record) = self
            .manager
            .load_session_metadata(session_storage_path, openbitfun_session_id)
            .await?
        else {
            return Ok(None);
        };
        if !record
            .custom_metadata
            .as_ref()
            .is_some_and(read_seed_history_context_pending)
        {
            return Ok(None);
        }
        let turns = self
            .manager
            .load_session_turns(session_storage_path, openbitfun_session_id)
            .await?;
        Ok(format_seeded_history_context(&turns))
    }

    pub(super) async fn mark_seed_history_context_pending(
        &self,
        session_storage_path: &Path,
        openbitfun_session_id: &str,
    ) -> OpenBitFunResult<()> {
        self.update_binding(session_storage_path, openbitfun_session_id, false, |metadata| {
            custom_fields(metadata).insert(
                CUSTOM_METADATA_SEED_HISTORY_CONTEXT_PENDING_KEY.into(),
                json!(true),
            );
            Ok(())
        })
        .await
    }

    pub(super) async fn clear_seed_history_context_pending(
        &self,
        session_storage_path: &Path,
        openbitfun_session_id: &str,
    ) -> OpenBitFunResult<()> {
        self.update_binding(session_storage_path, openbitfun_session_id, false, |metadata| {
            if let Some(Value::Object(fields)) = metadata.custom_metadata.as_mut() {
                fields.remove(CUSTOM_METADATA_SEED_HISTORY_CONTEXT_PENDING_KEY);
            }
            Ok(())
        })
        .await
    }

    /// Rebind a persisted Antigravity ACP session to a newly selected account.
    /// Clears the old account's remote session ID and recovery markers, preserves
    /// the selected model and thinking level, and marks history seeding pending
    /// when prior turns exist so the new account continues seamlessly.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn prepare_account_rebind(
        &self,
        session_storage_path: &Path,
        openbitfun_session_id: &str,
        target_account_id: &str,
        preserved_model_id: Option<&str>,
        preserved_reasoning_preset: Option<&str>,
        seed_history_context_pending: bool,
    ) -> OpenBitFunResult<()> {
        self.update_binding(
            session_storage_path,
            openbitfun_session_id,
            false,
            |metadata| {
                let custom = custom_fields(metadata);
                custom.insert(
                    CUSTOM_METADATA_ANTIGRAVITY_ACCOUNT_ID_KEY.into(),
                    json!(target_account_id),
                );
                custom.insert(CUSTOM_METADATA_REMOTE_SESSION_ID_KEY.into(), Value::Null);
                custom.remove(RESTORE_REQUIRED_KEY);
                custom.remove("acpHistoryGap");
                custom.remove(REPAIR_ATTEMPT_KEY);
                custom.insert(CUSTOM_METADATA_LAST_RESUME_ERROR_KEY.into(), Value::Null);
                if let Some(model_id) = preserved_model_id
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                {
                    custom.insert(
                        CUSTOM_METADATA_DEFAULT_MODEL_ID_KEY.into(),
                        json!(model_id),
                    );
                }
                if let Some(preset) = preserved_reasoning_preset
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                {
                    custom.insert(
                        CUSTOM_METADATA_DEFAULT_REASONING_PRESET_KEY.into(),
                        json!(preset),
                    );
                }
                if seed_history_context_pending {
                    custom.insert(
                        CUSTOM_METADATA_SEED_HISTORY_CONTEXT_PENDING_KEY.into(),
                        json!(true),
                    );
                }
                metadata.touch();
                Ok(())
            },
        )
        .await
    }

    async fn update_binding(
        &self,
        session_storage_path: &Path,
        openbitfun_session_id: &str,
        require_record: bool,
        update: impl FnOnce(&mut SessionMetadata) -> OpenBitFunResult<()>,
    ) -> OpenBitFunResult<()> {
        let updated = self
            .manager
            .update_session_metadata_if_present(session_storage_path, openbitfun_session_id, update)
            .await?;
        if require_record && !updated {
            return Err(OpenBitFunError::NotFound(format!(
                "ACP session record not found: {openbitfun_session_id}"
            )));
        }
        Ok(())
    }
}

fn repair_fingerprint(record: &SessionMetadata) -> String {
    let custom = record.custom_metadata.as_ref().unwrap_or(&Value::Null);
    format!(
        "{}|{}|{}|{}",
        read_remote_binding(custom).0.unwrap_or_default(),
        record.turn_count,
        record
            .last_turn
            .as_ref()
            .map_or("", |turn| turn.turn_id.as_str()),
        custom
            .get(PENDING_TURN_KEY)
            .and_then(|pending| pending.get("turnId"))
            .and_then(Value::as_str)
            .unwrap_or_default(),
    )
}

fn custom_fields(metadata: &mut SessionMetadata) -> &mut serde_json::Map<String, Value> {
    let custom = metadata.custom_metadata.get_or_insert(Value::Null);
    if let Value::Object(fields) = custom {
        return fields;
    }
    let mut fields = serde_json::Map::new();
    if !custom.is_null() {
        fields.insert("acpLegacyCustomMetadata".into(), custom.take());
    }
    *custom = Value::Object(fields);
    custom.as_object_mut().expect("initialized an object")
}

fn turn_position(catalog: &SessionTurnCatalog, turn_id: &str) -> (usize, bool) {
    match catalog
        .entries
        .iter()
        .find(|entry| entry.turn_id.as_deref() == Some(turn_id))
    {
        Some(entry) => (entry.storage_turn_index, true),
        None => (
            catalog
                .entries
                .last()
                .map_or(0, |entry| entry.storage_turn_index + 1),
            false,
        ),
    }
}

pub(super) fn read_remote_binding(custom: &Value) -> (Option<String>, bool) {
    let id = custom
        .get(CUSTOM_METADATA_REMOTE_SESSION_ID_KEY)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string);
    (id, custom[RESTORE_REQUIRED_KEY] == true)
}

fn write_remote_binding(
    fields: &mut serde_json::Map<String, Value>,
    remote_id: &str,
    require_restore: bool,
) {
    fields.insert(
        CUSTOM_METADATA_REMOTE_SESSION_ID_KEY.into(),
        json!(remote_id),
    );
    if require_restore {
        fields.insert(RESTORE_REQUIRED_KEY.into(), json!(true));
    } else {
        fields.remove(RESTORE_REQUIRED_KEY);
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let prefix: String = trimmed.chars().take(max_chars).collect();
    format!("{prefix}…")
}

fn format_seeded_history_context(turns: &[DialogTurnData]) -> Option<String> {
    use openbitfun_core::service::session::TurnStatus;

    let settled_turns: Vec<&DialogTurnData> = turns
        .iter()
        .filter(|turn| turn.status != TurnStatus::InProgress)
        .collect();
    if settled_turns.is_empty() {
        return None;
    }
    const MAX_TURNS: usize = 12;
    const MAX_USER_CHARS: usize = 800;
    const MAX_ASSISTANT_CHARS: usize = 1600;
    const MAX_TOTAL_CHARS: usize = 12_000;

    let start = settled_turns.len().saturating_sub(MAX_TURNS);
    let mut blocks = Vec::new();
    let mut total_chars = 0usize;

    for turn in &settled_turns[start..] {
        let user_text = truncate_chars(&turn.user_message.content, MAX_USER_CHARS);
        let mut assistant_text = turn
            .model_rounds
            .iter()
            .flat_map(|round| round.text_items.iter())
            .map(|item| item.content.trim())
            .filter(|content| !content.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
        if assistant_text.is_empty() {
            let tool_count = turn.count_tool_calls();
            let mut notes = Vec::new();
            if tool_count > 0 {
                let mut tool_names = Vec::new();
                for tool in turn
                    .model_rounds
                    .iter()
                    .flat_map(|round| round.tool_items.iter())
                {
                    if !tool_names.iter().any(|seen: &String| seen == &tool.tool_name) {
                        tool_names.push(tool.tool_name.clone());
                        if tool_names.len() >= 5 {
                            break;
                        }
                    }
                }
                notes.push(format!(
                    "ran {tool_count} tool call(s) ({})",
                    tool_names.join(", ")
                ));
            }
            match turn.status {
                TurnStatus::Error => {
                    let reason = turn
                        .error
                        .as_deref()
                        .map(|err| truncate_chars(err, 240))
                        .filter(|err| !err.is_empty())
                        .unwrap_or_else(|| "unknown error".to_string());
                    notes.push(format!("stopped before answering due to error: {reason}"));
                }
                TurnStatus::Cancelled => {
                    notes.push("cancelled before answering".to_string());
                }
                _ => {}
            }
            if !notes.is_empty() {
                assistant_text = format!("[Previous attempt {}]", notes.join("; "));
            }
        }
        let assistant_text = truncate_chars(&assistant_text, MAX_ASSISTANT_CHARS);
        if user_text.is_empty() && assistant_text.is_empty() {
            continue;
        }
        let mut entry = String::new();
        if !user_text.is_empty() {
            entry.push_str("User: ");
            entry.push_str(&user_text);
        }
        if !assistant_text.is_empty() {
            if !entry.is_empty() {
                entry.push('\n');
            }
            entry.push_str("Assistant: ");
            entry.push_str(&assistant_text);
        }
        let len = entry.chars().count();
        if total_chars + len > MAX_TOTAL_CHARS && !blocks.is_empty() {
            break;
        }
        total_chars += len;
        blocks.push(entry);
    }

    if blocks.is_empty() {
        return None;
    }

    let omitted_prefix = if start > 0 {
        format!("(Earlier {start} turn(s) omitted; showing the most recent turns below.)\n\n")
    } else {
        String::new()
    };

    Some(format!(
        "<flint_prior_conversation_history>\n\
         This session continues from prior conversation history (forked, switched account, or reattached after a remote session reset). \
         Use the transcript below as your conversation memory and continue naturally from where it left off.\n\n\
         {omitted_prefix}{}\n\
         </flint_prior_conversation_history>",
        blocks.join("\n\n---\n\n")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_repair_marker_only_holds_for_the_local_state_it_was_recorded_against() {
        let mut saved =
            SessionMetadata::new("s".into(), "chat".into(), "acp:x".into(), "primary".into());
        saved.custom_metadata =
            Some(json!({"acpRemoteSessionId": "remote", "acpHistoryGap": true}));
        assert!(!AcpSessionPersistence::repair_already_attempted(&saved));
        saved.custom_metadata.as_mut().unwrap()[REPAIR_ATTEMPT_KEY] = json!(3);
        assert!(!AcpSessionPersistence::repair_already_attempted(&saved));
        let marker = repair_fingerprint(&saved);
        saved.custom_metadata.as_mut().unwrap()[REPAIR_ATTEMPT_KEY] = json!(marker);
        assert!(AcpSessionPersistence::repair_already_attempted(&saved));
        saved.turn_count += 1;
        assert!(!AcpSessionPersistence::repair_already_attempted(&saved));
        saved.turn_count -= 1;
        saved.custom_metadata.as_mut().unwrap()["acpRemoteSessionId"] = json!("another");
        assert!(!AcpSessionPersistence::repair_already_attempted(&saved));
        saved.custom_metadata.as_mut().unwrap()["acpRemoteSessionId"] = json!("remote");
        saved.custom_metadata.as_mut().unwrap()[PENDING_TURN_KEY] = json!({"turnId": "pending"});
        assert!(!AcpSessionPersistence::repair_already_attempted(&saved));
    }

    #[test]
    fn reads_thought_level_from_session_options_or_default_preset() {
        let from_options = json!({
            "acpSessionOptions": {
                "configOptions": [
                    { "id": "thought_level", "category": "thought_level", "type": "select", "currentValue": "high", "options": [] }
                ]
            },
            "acpDefaultReasoningPreset": "medium"
        });
        assert_eq!(
            read_thought_level_from_custom_metadata(&from_options).as_deref(),
            Some("high")
        );
        let fallback = json!({
            "acpDefaultReasoningPreset": "low"
        });
        assert_eq!(
            read_thought_level_from_custom_metadata(&fallback).as_deref(),
            Some("low")
        );
    }

    #[test]
    fn seeded_history_skips_in_progress_turns_and_summarizes_failed_tool_turns() {
        use openbitfun_core::service::session::{
            ModelRoundData, ToolCallData, ToolItemData, TurnStatus, UserMessageData,
        };

        let mut failed_turn = DialogTurnData::new(
            "t1".into(),
            0,
            "s1".into(),
            UserMessageData {
                id: "u1".into(),
                content: "Why doesn't antigravity show diffs?".into(),
                timestamp: 1,
                metadata: None,
            },
        );
        failed_turn.status = TurnStatus::Error;
        failed_turn.error = Some("Individual quota reached.".into());
        failed_turn.model_rounds.push(ModelRoundData {
            id: "r1".into(),
            turn_id: "t1".into(),
            round_index: 0,
            round_group_id: None,
            timestamp: 1,
            start_time: 1,
            end_time: None,
            duration_ms: None,
            text_items: Vec::new(),
            tool_items: vec![ToolItemData {
                id: "tc1".into(),
                tool_name: "read_file".into(),
                tool_call: ToolCallData {
                    id: "tc1".into(),
                    input: Value::Null,
                },
                tool_result: None,
                ai_intent: None,
                start_time: 1,
                end_time: None,
                duration_ms: None,
                queue_wait_ms: None,
                preflight_ms: None,
                confirmation_wait_ms: None,
                execution_ms: None,
                order_index: Some(0),
                is_subagent_item: None,
                parent_task_tool_id: None,
                subagent_session_id: None,
                subagent_dialog_turn_id: None,
                attempt_id: None,
                attempt_index: None,
                subagent_model_id: None,
                subagent_model_display_name: None,
                status: None,
                interruption_reason: None,
            }],
            thinking_items: Vec::new(),
            provider_id: None,
            model_config_id: None,
            effective_model_name: None,
            routing: None,
            first_chunk_ms: None,
            first_visible_output_ms: None,
            stream_duration_ms: None,
            ttft_ms: None,
            attempt_count: None,
            attempt_diagnostics: Vec::new(),
            failure_category: None,
            token_details: None,
            status: "failed".into(),
        });

        let in_progress_turn = DialogTurnData::new(
            "t2".into(),
            1,
            "s1".into(),
            UserMessageData {
                id: "u2".into(),
                content: "继续".into(),
                timestamp: 2,
                metadata: None,
            },
        );

        let seeded = format_seeded_history_context(&[failed_turn, in_progress_turn])
            .expect("should format prior failed turn");
        assert!(seeded.contains("Why doesn't antigravity show diffs?"));
        assert!(seeded.contains("ran 1 tool call(s) (read_file)"));
        assert!(seeded.contains("Individual quota reached."));
        assert!(!seeded.contains("继续"));
    }
}

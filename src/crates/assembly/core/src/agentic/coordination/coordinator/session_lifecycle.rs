//! Session creation, restoration, configuration, and deletion.

use super::model_routing::{apply_primary_agent_model_default, snapshot_normal_session_model};
use super::{resolve_loaded_session_storage_by_id, ConversationCoordinator};
use crate::agentic::core::{
    Message, Session, SessionConfig, SessionContinuationPolicy, SessionKind, SessionState,
    SessionSummary,
};
use crate::agentic::events::AgenticEvent;
use crate::agentic::session::session_store_port::CoreSessionStorePort;
use crate::agentic::workspace::WorkspaceServices;
use crate::agentic::WorkspaceBinding;
use crate::native_hooks::{self, NativeHookSessionFacts};
use crate::service::session::{
    SessionMemoryMode, SessionMetadata, SessionStatus, SESSION_PROVIDER_ACP,
    SESSION_PROVIDER_METADATA_KEY,
};
use crate::service::workspace::WorkspaceActivityMode;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use log::{debug, info, warn};
use openbitfun_runtime_ports::{
    SessionStoragePathRequest, SessionStoragePathResolution, SessionStorePort,
};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use tokio::time::Duration;

/// User-facing admission must agree with delegated reuse. Fresh-only children
/// execute their initial turn through the dedicated hidden-subagent route.
pub(in crate::agentic::coordination) fn ensure_session_accepts_conversation(
    session: &Session,
) -> OpenBitFunResult<()> {
    if session.kind == SessionKind::Subagent
        && session.config.continuation_policy == SessionContinuationPolicy::FreshOnly
    {
        return Err(OpenBitFunError::Validation(
            "subagent_follow_up_unsupported: this subagent session is fresh-only; start a new Task invocation"
                .to_string(),
        ));
    }
    Ok(())
}

impl ConversationCoordinator {
    /// Create a new session
    pub async fn create_session(
        &self,
        session_name: String,
        agent_type: String,
        config: SessionConfig,
    ) -> OpenBitFunResult<Session> {
        let workspace_path = config.workspace_path.clone().ok_or_else(|| {
            OpenBitFunError::Validation(
                "workspace_path is required when creating a session".to_string(),
            )
        })?;
        self.create_session_with_workspace_and_creator(
            None,
            session_name,
            agent_type,
            config,
            workspace_path,
            None,
        )
        .await
    }

    /// Create a new session with optional session ID
    pub async fn create_session_with_id(
        &self,
        session_id: Option<String>,
        session_name: String,
        agent_type: String,
        config: SessionConfig,
    ) -> OpenBitFunResult<Session> {
        let workspace_path = config.workspace_path.clone().ok_or_else(|| {
            OpenBitFunError::Validation(
                "workspace_path is required when creating a session".to_string(),
            )
        })?;
        self.create_session_with_workspace_and_creator(
            session_id,
            session_name,
            agent_type,
            config,
            workspace_path,
            None,
        )
        .await
    }

    /// Create a new session with optional session ID and workspace binding.
    /// `workspace_path` is forwarded in the `SessionCreated` event and also stored
    /// in the session's in-memory config so it can be retrieved without disk access.
    pub async fn create_session_with_workspace(
        &self,
        session_id: Option<String>,
        session_name: String,
        agent_type: String,
        config: SessionConfig,
        workspace_path: String,
    ) -> OpenBitFunResult<Session> {
        self.create_session_with_workspace_and_creator(
            session_id,
            session_name,
            agent_type,
            config,
            workspace_path,
            None,
        )
        .await
    }

    fn is_reusable_cold_blank_metadata(
        metadata: &SessionMetadata,
        normalized_agent_type: &str,
    ) -> bool {
        if metadata.status != SessionStatus::Active {
            return false;
        }
        if metadata.should_hide_from_user_lists() {
            return false;
        }
        if metadata.turn_count > 0 || metadata.message_count > 0 || metadata.last_turn.is_some() {
            return false;
        }
        let is_acp = metadata
            .custom_metadata
            .as_ref()
            .and_then(|custom| custom.get(SESSION_PROVIDER_METADATA_KEY))
            .and_then(serde_json::Value::as_str)
            == Some(SESSION_PROVIDER_ACP);
        if is_acp {
            return false;
        }
        Self::normalize_agent_type(&metadata.agent_type) == normalized_agent_type
    }

    /// Atomically find and claim an unclaimed cold blank persisted session for the
    /// given workspace and agent type, or return `None` if none is available.
    ///
    /// Serializes claims per effective storage root and establishes exclusive
    /// session writer/runtime ownership via `restore_session_from_storage_path`
    /// before returning, so two concurrent callers or windows can never receive
    /// the same blank session ID or collide on deletion.
    pub async fn claim_reusable_blank_session(
        &self,
        workspace_path: &str,
        agent_type: &str,
        config: &SessionConfig,
    ) -> OpenBitFunResult<Option<Session>> {
        let mut normalized = config.clone();
        normalized.workspace_path = Some(workspace_path.to_string());
        crate::agentic::workspace::normalize_session_workspace(&mut normalized).await?;
        self.ensure_runtime_ownership(
            Path::new(workspace_path),
            normalized.remote_connection_id.as_deref(),
            normalized.remote_ssh_host.as_deref(),
        )?;
        normalized.workspace_id = Self::resolve_workspace_id_for_config(&normalized).await;

        let storage_path = self
            .session_storage_for_reference(
                normalized.workspace_id.as_deref(),
                normalized
                    .project_workspace_path
                    .as_deref()
                    .unwrap_or(workspace_path),
                normalized.remote_connection_id.as_deref(),
                normalized.remote_ssh_host.as_deref(),
            )
            .await?;

        let storage_key = storage_path.to_string_lossy().into_owned();
        let _claim_guard = self.blank_session_claim_locks.lock(&storage_key).await;

        let normalized_agent_type = Self::normalize_agent_type(agent_type);
        let mut candidates = self
            .session_manager
            .persistence_manager()
            .list_session_metadata(&storage_path)
            .await?;
        candidates.sort_by(|a, b| {
            b.last_active_at
                .cmp(&a.last_active_at)
                .then_with(|| b.created_at.cmp(&a.created_at))
                .then_with(|| a.session_id.cmp(&b.session_id))
        });

        for candidate in candidates {
            if !Self::is_reusable_cold_blank_metadata(&candidate, &normalized_agent_type) {
                continue;
            }
            if self
                .session_manager
                .get_session(&candidate.session_id)
                .is_some()
            {
                continue;
            }
            match self
                .restore_session_from_storage_path(&storage_path, &candidate.session_id)
                .await
            {
                Ok(session) => {
                    if !session.dialog_turn_ids.is_empty()
                        || !matches!(session.state, SessionState::Idle)
                    {
                        continue;
                    }
                    debug!(
                        "Atomically claimed reusable cold blank session: session_id={}, workspace_path={}",
                        session.session_id, workspace_path
                    );
                    return Ok(Some(session));
                }
                Err(OpenBitFunError::SessionInUse { .. }) | Err(OpenBitFunError::NotFound(_)) => {
                    debug!(
                        "Skipping unavailable blank session candidate: session_id={}",
                        candidate.session_id
                    );
                    continue;
                }
                Err(error) => return Err(error),
            }
        }

        Ok(None)
    }

    /// Reuse an unclaimed cold blank session matching `(workspace_path, agent_type)` if one
    /// is available, or create a brand-new session. Returns `(session, reused)`.
    pub async fn reuse_or_create_session_with_workspace(
        &self,
        session_name: String,
        agent_type: String,
        config: SessionConfig,
        workspace_path: String,
    ) -> OpenBitFunResult<(Session, bool)> {
        if let Some(reused) = self
            .claim_reusable_blank_session(&workspace_path, &agent_type, &config)
            .await?
        {
            return Ok((reused, true));
        }
        let created = self
            .create_session_with_workspace(None, session_name, agent_type, config, workspace_path)
            .await?;
        Ok((created, false))
    }

    /// Re-enable (or disable) the tool loop of an already persisted session.
    ///
    /// Session configs are written once at creation, so a host that changes its
    /// tool policy would otherwise only affect newly created sessions.
    pub async fn update_session_tool_enablement(
        &self,
        session_id: &str,
        enable_tools: bool,
    ) -> OpenBitFunResult<()> {
        self.ensure_session_runtime_ownership(session_id, None)?;

        if self
            .session_manager
            .update_session_tool_enablement(session_id, enable_tools)
            .await?
        {
            info!(
                "Coordinator updated session tool enablement: session_id={}, enable_tools={}",
                session_id, enable_tools
            );
        }

        Ok(())
    }

    /// Common creation entry point for normal persisted sessions.
    ///
    /// Delegated subagent sessions use the hidden-subagent creation path instead.
    pub async fn create_session_with_workspace_and_creator(
        &self,
        session_id: Option<String>,
        session_name: String,
        agent_type: String,
        config: SessionConfig,
        workspace_path: String,
        created_by: Option<String>,
    ) -> OpenBitFunResult<Session> {
        self.create_session_with_workspace_and_creator_internal(
            session_id,
            session_name,
            agent_type,
            config,
            workspace_path,
            created_by,
            false,
        )
        .await
    }

    pub(super) async fn create_session_with_workspace_and_creator_internal(
        &self,
        session_id: Option<String>,
        session_name: String,
        agent_type: String,
        mut config: SessionConfig,
        workspace_path: String,
        created_by: Option<String>,
        transient: bool,
    ) -> OpenBitFunResult<Session> {
        // Persist the workspace binding inside the session config so execution can
        // consistently restore the correct workspace regardless of the entry point.
        config.workspace_path = Some(workspace_path.clone());
        crate::agentic::workspace::normalize_session_workspace(&mut config).await?;
        self.ensure_runtime_ownership(
            Path::new(&workspace_path),
            config.remote_connection_id.as_deref(),
            config.remote_ssh_host.as_deref(),
        )?;
        config.workspace_id = Self::resolve_workspace_id_for_config(&config).await;
        let agent_type = Self::normalize_agent_type(&agent_type);
        let expected_route_key = config.agent_route_key.clone();
        let workspace_binding = Self::build_workspace_binding(&config).await;
        let external_sources_supported = workspace_binding
            .as_ref()
            .is_some_and(|workspace| !workspace.is_remote());
        let primary_agent_binding = Self::resolve_primary_agent_for_workspace(
            &agent_type,
            config.workspace_id.as_deref(),
            external_sources_supported,
            None,
            expected_route_key.as_deref(),
        )
        .await?;
        config.agent_route_owner = primary_agent_binding.route_owner;
        config.agent_route_key = primary_agent_binding.route_key.clone();
        apply_primary_agent_model_default(
            &mut config,
            primary_agent_binding.model_binding.as_ref(),
        );
        let defaults = Self::agent_model_defaults().await?;
        snapshot_normal_session_model(&mut config, &defaults)?;
        let session = if transient {
            self.session_manager
                .create_transient_session_with_id_and_details(
                    session_id,
                    session_name,
                    agent_type,
                    config,
                    created_by,
                    SessionKind::Standard,
                )
                .await?
        } else {
            self.session_manager
                .create_session_with_id_and_creator(
                    session_id,
                    session_name,
                    agent_type,
                    config,
                    created_by,
                )
                .await?
        };

        if !transient {
            Self::track_session_workspace_activity_best_effort(
                &session.config,
                WorkspaceActivityMode::RefreshMetadata,
                "session_created",
            )
            .await;
        }

        // SessionManager::create_session_with_id_and_creator already persists the
        // session into the effective workspace session storage path. Avoid writing
        // a second copy here using the raw workspace path, because remote workspaces
        // resolve to a different effective storage path and double-writing can leave
        // metadata/turn files split across two locations.

        self.emit_event(AgenticEvent::SessionCreated {
            session_id: session.session_id.clone(),
            session_name: session.session_name.clone(),
            agent_type: session.agent_type.clone(),
            workspace_path: Some(workspace_path),
            project_workspace_path: session.config.project_workspace_path.clone(),
            execution_target: session.config.execution_target.clone(),
            workspace_id: session.config.workspace_id.clone(),
            remote_connection_id: session.config.remote_connection_id.clone(),
            remote_ssh_host: session.config.remote_ssh_host.clone(),
        })
        .await;
        Self::dispatch_session_start_hooks(&session, "startup").await;
        Ok(session)
    }

    /// Session-scope hook facts. Session-lifecycle events carry no turn id.
    pub(super) fn session_hook_facts<'a>(
        session: &'a Session,
        workspace_root: Option<&'a Path>,
        is_remote_workspace: bool,
        workspace_services: Option<&'a WorkspaceServices>,
    ) -> NativeHookSessionFacts<'a> {
        NativeHookSessionFacts {
            workspace_id: session.config.workspace_id.as_deref(),
            session_id: &session.session_id,
            turn_id: None,
            workspace_root,
            is_remote_workspace,
            model: session.config.model_id.as_deref().unwrap_or_default(),
            bypass_permissions: false,
            workspace_services,
        }
    }

    /// Whether hook dispatch for this session must be skipped as remote.
    ///
    /// The workspace binding is the authority — a persisted `SessionConfig`
    /// can legitimately lose its remote connection id. A session that binds
    /// no workspace at all is treated as remote so dispatch fails closed.
    pub(super) async fn session_hooks_are_remote(session: &Session) -> bool {
        match Self::build_workspace_binding(&session.config).await {
            Some(binding) => binding.is_remote(),
            None => session.config.workspace_path.is_some(),
        }
    }

    /// Run SessionStart hooks. `source` follows the Codex vocabulary:
    /// `startup` | `resume` | `clear` | `compact`.
    async fn dispatch_session_start_hooks(session: &Session, source: &str) {
        let binding = Self::build_workspace_binding(&session.config).await;
        let workspace_root = binding.as_ref().map(|binding| binding.root_path());
        let is_remote = Self::session_hooks_are_remote(session).await;
        let workspace_services = match Self::build_workspace_services(&binding).await {
            Ok(services) => services,
            Err(error) => {
                warn!(
                    "SessionStart project Hooks are unavailable for the workspace: {}",
                    error
                );
                None
            }
        };
        native_hooks::dispatch_session_start(
            Self::session_hook_facts(
                session,
                workspace_root,
                is_remote,
                workspace_services.as_ref(),
            ),
            source,
        )
        .await;
    }

    /// Create a hidden internal subagent session that is persisted but excluded
    /// from normal user-facing session lists.
    pub async fn create_hidden_subagent_session_with_workspace(
        &self,
        session_id: Option<String>,
        session_name: String,
        agent_type: String,
        mut config: SessionConfig,
        workspace_path: String,
        created_by: Option<String>,
    ) -> OpenBitFunResult<Session> {
        config.workspace_path = Some(workspace_path);
        self.ensure_runtime_ownership(
            Path::new(
                config
                    .workspace_path
                    .as_deref()
                    .expect("workspace path was assigned above"),
            ),
            config.remote_connection_id.as_deref(),
            config.remote_ssh_host.as_deref(),
        )?;
        config.workspace_id = Self::resolve_workspace_id_for_config(&config).await;
        let agent_type = Self::normalize_agent_type(&agent_type);
        self.create_hidden_subagent_session(
            session_id,
            session_name,
            agent_type,
            config,
            created_by,
        )
        .await
    }

    /// Create a hidden subagent session for internal AI execution.
    /// Unlike `create_session`, this does NOT emit `SessionCreated` to the transport layer,
    /// because hidden child sessions are internal implementation details of the execution engine
    /// and must never appear as top-level items in the UI.
    pub(super) async fn create_hidden_subagent_session(
        &self,
        session_id: Option<String>,
        session_name: String,
        agent_type: String,
        config: SessionConfig,
        created_by: Option<String>,
    ) -> OpenBitFunResult<Session> {
        self.create_hidden_agent_session(
            session_id,
            session_name,
            agent_type,
            config,
            created_by,
            SessionKind::Subagent,
        )
        .await
    }

    pub(super) async fn create_hidden_agent_session(
        &self,
        session_id: Option<String>,
        session_name: String,
        agent_type: String,
        config: SessionConfig,
        created_by: Option<String>,
        kind: SessionKind,
    ) -> OpenBitFunResult<Session> {
        self.create_hidden_agent_session_with_durability(
            session_id,
            session_name,
            agent_type,
            config,
            created_by,
            kind,
            false,
        )
        .await
    }

    pub(super) async fn create_hidden_agent_session_with_durability(
        &self,
        session_id: Option<String>,
        session_name: String,
        agent_type: String,
        config: SessionConfig,
        created_by: Option<String>,
        kind: SessionKind,
        transient: bool,
    ) -> OpenBitFunResult<Session> {
        if transient {
            self.session_manager
                .create_transient_session_with_id_and_details(
                    session_id,
                    session_name,
                    agent_type,
                    config,
                    created_by,
                    kind,
                )
                .await
        } else {
            self.session_manager
                .create_session_with_id_and_details(
                    session_id,
                    session_name,
                    agent_type,
                    config,
                    created_by,
                    kind,
                )
                .await
        }
    }

    pub(super) async fn resolve_session_restore_scope(
        &self,
        workspace_path: &str,
        remote_connection_id: Option<&str>,
        remote_ssh_host: Option<&str>,
    ) -> OpenBitFunResult<SessionStoragePathResolution> {
        let request = SessionStoragePathRequest {
            workspace_path: PathBuf::from(workspace_path),
            remote_connection_id: remote_connection_id.map(ToOwned::to_owned),
            remote_ssh_host: remote_ssh_host.map(ToOwned::to_owned),
        };

        CoreSessionStorePort::with_path_manager(self.session_manager.path_manager())
            .resolve_session_storage_path(request)
            .await
            .map_err(|error| OpenBitFunError::Session(error.to_string()))
    }

    /// Storage scope for a request that targets an already loaded session.
    ///
    /// A loaded session carries the workspace ID it was admitted with, so a
    /// locator that merely re-states that session's own execution or project
    /// root is resolved by ID. Re-resolving the bare path would hit the legacy
    /// path adapter, which correctly refuses to choose between a local record
    /// and an (inactive) SSH record that share the same root string.
    ///
    /// The legacy path adapter remains the fallback when the session has no
    /// workspace ID, when the locator names some other root, or when the
    /// request explicitly selects a different SSH connection, so mismatched
    /// requests keep failing the storage-binding check instead of silently
    /// adopting the session's binding.
    pub(super) async fn resolve_loaded_session_restore_scope(
        &self,
        session_config: &SessionConfig,
        workspace_path: &str,
        remote_connection_id: Option<&str>,
        remote_ssh_host: Option<&str>,
    ) -> OpenBitFunResult<SessionStoragePathResolution> {
        let port = CoreSessionStorePort::with_path_manager(self.session_manager.path_manager());
        if let Some(resolution) = resolve_loaded_session_storage_by_id(
            &port,
            session_config,
            workspace_path,
            remote_connection_id,
            remote_ssh_host,
        )
        .await
        {
            return resolution.map_err(|error| OpenBitFunError::Session(error.to_string()));
        }
        self.resolve_session_restore_scope(workspace_path, remote_connection_id, remote_ssh_host)
            .await
    }

    pub(super) fn require_main_session_workspace(
        &self,
        session_id: &str,
    ) -> OpenBitFunResult<PathBuf> {
        let session = self
            .session_manager
            .get_session(session_id)
            .ok_or_else(|| OpenBitFunError::NotFound(format!("Session not found: {session_id}")))?;
        if matches!(
            session.kind,
            SessionKind::Subagent | SessionKind::EphemeralChild
        ) {
            return Err(OpenBitFunError::Validation(
                "Thread goals are only available for main sessions".to_string(),
            ));
        }
        session
            .config
            .workspace_path
            .as_deref()
            .map(Path::new)
            .map(Path::to_path_buf)
            .ok_or_else(|| {
                OpenBitFunError::Validation(format!(
                    "Session workspace_path is missing: {session_id}"
                ))
            })
    }

    pub(super) async fn require_main_session_storage_path(
        &self,
        session_id: &str,
    ) -> OpenBitFunResult<PathBuf> {
        self.require_main_session_workspace(session_id)?;
        self.session_manager
            .effective_session_storage_path(session_id)
            .await
            .ok_or_else(|| {
                OpenBitFunError::Validation(format!(
                    "Session storage path is unavailable: {session_id}"
                ))
            })
    }

    /// Delete session
    pub async fn delete_session(
        &self,
        workspace_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<()> {
        let session_storage_path = self
            .session_manager
            .resolve_storage_path_for_workspace_path(workspace_path)
            .await?;
        let has_revert_state = self
            .session_manager
            .persistence_manager()
            .load_session_revert_state(&session_storage_path, session_id)
            .await?
            .is_some();
        if has_revert_state
            && !self
                .session_manager
                .is_session_loaded_from_storage_path(&session_storage_path, session_id)?
        {
            self.restore_internal_session_from_storage_path(&session_storage_path, session_id)
                .await?;
        }
        let _mutation_guard = self
            .session_manager
            .acquire_session_mutation(session_id)
            .await?;
        self.session_manager
            .validate_session_storage_path_binding(session_id, &session_storage_path)?;
        self.reconcile_session_revert_locked(&session_storage_path, session_id)
            .await?;
        // SessionEnd hooks observe the session before its state is gone.
        // Their timeout is capped tightly so deletion cannot hang.
        let session_hook_facts = match self.session_manager.get_session(session_id) {
            Some(session) => Some((
                Self::session_hooks_are_remote(&session).await,
                session.config.model_id.clone().unwrap_or_default(),
                session.config.workspace_id.clone(),
                match Self::build_workspace_services(
                    &Self::build_workspace_binding(&session.config).await,
                )
                .await
                {
                    Ok(services) => services,
                    Err(error) => {
                        warn!("SessionEnd project Hooks are unavailable: {}", error);
                        None
                    }
                },
            )),
            None => None,
        };
        if let Some((is_remote_workspace, model, workspace_id, workspace_services)) =
            session_hook_facts
        {
            native_hooks::dispatch_session_end(
                NativeHookSessionFacts {
                    workspace_id: workspace_id.as_deref(),
                    session_id,
                    turn_id: None,
                    workspace_root: Some(workspace_path),
                    is_remote_workspace,
                    model: &model,
                    bypass_permissions: false,
                    workspace_services: workspace_services.as_ref(),
                },
                "other",
            )
            .await;
        } else {
            native_hooks::clear_session_hook_state(session_id);
        }
        self.session_manager
            .delete_session_locked(workspace_path, session_id)
            .await?;
        self.thread_goal_runtimes.remove(session_id);
        self.background_subagent_outcomes
            .delete_session_references(session_id)
            .await?;
        self.emit_event(AgenticEvent::SessionDeleted {
            session_id: session_id.to_string(),
        })
        .await;
        Ok(())
    }

    /// Releases one connection-scoped Session family through the same
    /// coordination owner used by durable Session deletion. Coordination rows
    /// and live background outcomes are removed before runtime state so a
    /// failed cleanup can be retried without losing the family identity.
    pub(crate) async fn discard_transient_session(
        &self,
        workspace_path: &Path,
        remote_connection_id: Option<&str>,
        remote_ssh_host: Option<&str>,
        session_id: &str,
    ) -> OpenBitFunResult<bool> {
        let family = self.session_manager.transient_session_family_postorder(
            workspace_path,
            remote_connection_id,
            remote_ssh_host,
            session_id,
        )?;
        if family.is_empty() {
            return Ok(false);
        }
        for related_session_id in &family {
            self.background_subagent_outcomes
                .delete_session_references(related_session_id)
                .await?;
        }
        self.session_manager
            .discard_transient_session(
                workspace_path,
                remote_connection_id,
                remote_ssh_host,
                session_id,
            )
            .await
    }

    pub async fn delete_hidden_subagent_sessions_for_parent_turns(
        &self,
        workspace_path: &Path,
        parent_session_id: &str,
        parent_dialog_turn_ids: &HashSet<String>,
    ) -> OpenBitFunResult<Vec<String>> {
        let session_ids = self
            .collect_hidden_subagent_sessions_for_parent_turns(
                workspace_path,
                parent_session_id,
                parent_dialog_turn_ids,
            )
            .await?;

        let rolled_back_turn_ids = parent_dialog_turn_ids.iter().cloned().collect::<Vec<_>>();
        self.background_subagent_outcomes
            .rollback_parent_turns(parent_session_id, &rolled_back_turn_ids)
            .await?;

        let mut deleted_session_ids = Vec::new();

        for session_id in session_ids {
            self.delete_hidden_subagent_session(workspace_path, parent_session_id, &session_id)
                .await?;
            deleted_session_ids.push(session_id);
        }

        Ok(deleted_session_ids)
    }

    pub(crate) async fn initialize_fork_coordination(
        &self,
        source_session_id: &str,
        target_session_id: &str,
    ) -> OpenBitFunResult<()> {
        self.background_subagent_outcomes
            .initialize_fork(source_session_id, target_session_id)
            .await
    }

    pub(crate) async fn collect_hidden_subagent_sessions_for_parent_turns(
        &self,
        workspace_path: &Path,
        parent_session_id: &str,
        parent_dialog_turn_ids: &HashSet<String>,
    ) -> OpenBitFunResult<Vec<String>> {
        self.session_manager
            .collect_hidden_subagent_cascade_for_parent_turns(
                workspace_path,
                parent_session_id,
                parent_dialog_turn_ids,
            )
            .await
    }

    pub(crate) async fn delete_hidden_subagent_session(
        &self,
        workspace_path: &Path,
        parent_session_id: &str,
        session_id: &str,
    ) -> OpenBitFunResult<()> {
        if let Err(e) = self
            .cancel_active_turn_for_session(session_id, Duration::from_secs(2))
            .await
        {
            warn!(
                "Failed to cancel hidden subagent session before deletion: session_id={}, parent_session_id={}, error={}",
                session_id, parent_session_id, e
            );
        }

        self.delete_session(workspace_path, session_id).await
    }

    /// Restore session
    pub async fn restore_session(
        &self,
        workspace_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<Session> {
        self.ensure_runtime_ownership(workspace_path, None, None)?;
        let session = self
            .session_manager
            .restore_session(workspace_path, session_id)
            .await?;
        self.reconcile_restored_session(session_id, session).await
    }

    async fn reconcile_restored_session<T>(
        &self,
        session_id: &str,
        restored: T,
    ) -> OpenBitFunResult<T> {
        let session_storage_path = self
            .session_manager
            .effective_session_storage_path(session_id)
            .await
            .ok_or_else(|| {
                OpenBitFunError::NotFound(format!("Session storage path not found: {session_id}"))
            })?;
        let _mutation_guard = self
            .session_manager
            .acquire_session_mutation(session_id)
            .await?;
        self.reconcile_session_revert_locked(&session_storage_path, session_id)
            .await?;
        Ok(restored)
    }

    pub async fn restore_session_from_storage_path(
        &self,
        session_storage_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<Session> {
        let session = self
            .session_manager
            .restore_session_from_storage_path(session_storage_path, session_id)
            .await?;
        self.reconcile_restored_session(session_id, session).await
    }

    pub async fn restore_internal_session_from_storage_path(
        &self,
        session_storage_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<Session> {
        let session = self
            .session_manager
            .restore_internal_session_from_storage_path(session_storage_path, session_id)
            .await?;
        self.reconcile_restored_session(session_id, session).await
    }

    pub async fn restore_session_for_workspace(
        &self,
        request: SessionStoragePathRequest,
        session_id: &str,
    ) -> OpenBitFunResult<Session> {
        self.ensure_runtime_ownership(
            &request.workspace_path,
            request.remote_connection_id.as_deref(),
            request.remote_ssh_host.as_deref(),
        )?;
        let session = self
            .session_manager
            .restore_session_for_workspace(request, session_id)
            .await?;
        self.reconcile_restored_session(session_id, session).await
    }

    /// Restore a persisted session for a workspace named by ID. The record
    /// selects the runtime scope and the storage; the legacy `(path,
    /// connection, ssh)` selector only serves references that predate IDs.
    pub async fn restore_session_for_workspace_reference(
        &self,
        workspace_id: Option<&str>,
        legacy_path: &str,
        legacy_connection_id: Option<&str>,
        legacy_ssh_host: Option<&str>,
        session_id: &str,
    ) -> OpenBitFunResult<Session> {
        let session_storage_path = self
            .session_storage_for_reference(
                workspace_id,
                legacy_path,
                legacy_connection_id,
                legacy_ssh_host,
            )
            .await?;
        let session = self
            .session_manager
            .restore_session_from_storage_path(&session_storage_path, session_id)
            .await?;
        self.reconcile_restored_session(session_id, session).await
    }

    /// Load a persisted user session back into this runtime before accepting
    /// user work for it. Idle sessions may be released from memory while a
    /// remote controller keeps showing them; its next message must find the
    /// same session instead of being refused.
    ///
    /// The storage binding committed when this process admitted the session
    /// wins. Without one (e.g. after a host restart) the persisted workspace
    /// binding selects storage and takes runtime ownership, exactly as a
    /// mobile remote submission does.
    pub(crate) async fn restore_unloaded_session_for_admission(
        &self,
        session_id: &str,
    ) -> OpenBitFunResult<()> {
        if self.session_manager.get_session(session_id).is_some() {
            return Ok(());
        }
        if let Some(storage_path) = self
            .session_manager
            .committed_session_storage_path_for(session_id)
        {
            self.restore_session_from_storage_path(&storage_path, session_id)
                .await?;
            return Ok(());
        }
        let binding = self
            .session_manager
            .resolve_session_workspace_binding(session_id)
            .await
            .ok_or_else(|| {
                OpenBitFunError::NotFound(format!(
                    "Session workspace is unavailable on this host: {session_id}"
                ))
            })?;
        self.restore_session_for_workspace_binding(&binding, session_id)
            .await?;
        Ok(())
    }

    /// Restore a persisted session through its resolved workspace binding.
    pub async fn restore_session_for_workspace_binding(
        &self,
        binding: &WorkspaceBinding,
        session_id: &str,
    ) -> OpenBitFunResult<Session> {
        let ssh_host = binding
            .is_remote()
            .then(|| binding.session_identity.hostname.clone())
            .filter(|value| !value.trim().is_empty());
        self.restore_session_for_workspace_reference(
            binding.workspace_id.as_deref(),
            &binding.logical_workspace_path_string(),
            binding.connection_id(),
            ssh_host.as_deref(),
            session_id,
        )
        .await
    }

    pub async fn restore_internal_session_for_workspace(
        &self,
        request: SessionStoragePathRequest,
        session_id: &str,
    ) -> OpenBitFunResult<Session> {
        self.ensure_runtime_ownership(
            &request.workspace_path,
            request.remote_connection_id.as_deref(),
            request.remote_ssh_host.as_deref(),
        )?;
        let session = self
            .session_manager
            .restore_internal_session_for_workspace(request, session_id)
            .await?;
        self.reconcile_restored_session(session_id, session).await
    }

    pub async fn restore_internal_session(
        &self,
        workspace_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<Session> {
        self.ensure_runtime_ownership(workspace_path, None, None)?;
        let session = self
            .session_manager
            .restore_internal_session(workspace_path, session_id)
            .await?;
        self.reconcile_restored_session(session_id, session).await
    }

    /// Restore session and return the persisted turns read during restore.
    pub async fn restore_session_with_turns(
        &self,
        workspace_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<(Session, Vec<crate::service::session::DialogTurnData>)> {
        self.ensure_runtime_ownership(workspace_path, None, None)?;
        let restored = self
            .session_manager
            .restore_session_with_turns(workspace_path, session_id)
            .await?;
        self.reconcile_restored_session(session_id, restored).await
    }

    pub async fn restore_session_with_turns_from_storage_path(
        &self,
        session_storage_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<(Session, Vec<crate::service::session::DialogTurnData>)> {
        let restored = self
            .session_manager
            .restore_session_with_turns_from_storage_path(session_storage_path, session_id)
            .await?;
        self.reconcile_restored_session(session_id, restored).await
    }

    pub async fn restore_internal_session_with_turns_from_storage_path(
        &self,
        session_storage_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<(Session, Vec<crate::service::session::DialogTurnData>)> {
        let restored = self
            .session_manager
            .restore_internal_session_with_turns_from_storage_path(session_storage_path, session_id)
            .await?;
        self.reconcile_restored_session(session_id, restored).await
    }

    pub async fn restore_session_with_turns_for_workspace(
        &self,
        request: SessionStoragePathRequest,
        session_id: &str,
    ) -> OpenBitFunResult<(Session, Vec<crate::service::session::DialogTurnData>)> {
        self.ensure_runtime_ownership(
            &request.workspace_path,
            request.remote_connection_id.as_deref(),
            request.remote_ssh_host.as_deref(),
        )?;
        let restored = self
            .session_manager
            .restore_session_with_turns_for_workspace(request, session_id)
            .await?;
        self.reconcile_restored_session(session_id, restored).await
    }

    pub async fn restore_internal_session_with_turns_for_workspace(
        &self,
        request: SessionStoragePathRequest,
        session_id: &str,
    ) -> OpenBitFunResult<(Session, Vec<crate::service::session::DialogTurnData>)> {
        self.ensure_runtime_ownership(
            &request.workspace_path,
            request.remote_connection_id.as_deref(),
            request.remote_ssh_host.as_deref(),
        )?;
        let restored = self
            .session_manager
            .restore_internal_session_with_turns_for_workspace(request, session_id)
            .await?;
        self.reconcile_restored_session(session_id, restored).await
    }

    pub async fn restore_internal_session_with_turns(
        &self,
        workspace_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<(Session, Vec<crate::service::session::DialogTurnData>)> {
        self.ensure_runtime_ownership(workspace_path, None, None)?;
        let restored = self
            .session_manager
            .restore_internal_session_with_turns(workspace_path, session_id)
            .await?;
        self.reconcile_restored_session(session_id, restored).await
    }

    /// Restore only the UI-visible persisted session view.
    pub async fn restore_session_view(
        &self,
        workspace_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<(Session, Vec<crate::service::session::DialogTurnData>)> {
        self.session_manager
            .restore_session_view(workspace_path, session_id)
            .await
    }

    pub async fn restore_session_view_timed(
        &self,
        workspace_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<(
        Session,
        Vec<crate::service::session::DialogTurnData>,
        crate::agentic::session::session_manager::SessionViewRestoreTiming,
    )> {
        self.session_manager
            .restore_session_view_timed(workspace_path, session_id)
            .await
    }

    pub async fn restore_session_view_for_workspace_timed(
        &self,
        request: SessionStoragePathRequest,
        session_id: &str,
    ) -> OpenBitFunResult<(
        Session,
        Vec<crate::service::session::DialogTurnData>,
        crate::agentic::session::session_manager::SessionViewRestoreTiming,
    )> {
        self.session_manager
            .restore_session_view_for_workspace_timed(request, session_id)
            .await
    }

    pub async fn restore_session_view_from_storage_path_timed(
        &self,
        session_storage_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<(
        Session,
        Vec<crate::service::session::DialogTurnData>,
        crate::agentic::session::session_manager::SessionViewRestoreTiming,
    )> {
        self.session_manager
            .restore_session_view_from_storage_path_timed(session_storage_path, session_id)
            .await
    }

    pub async fn restore_session_view_tail(
        &self,
        workspace_path: &Path,
        session_id: &str,
        tail_turn_count: usize,
    ) -> OpenBitFunResult<(Session, Vec<crate::service::session::DialogTurnData>, usize)> {
        self.session_manager
            .restore_session_view_tail(workspace_path, session_id, tail_turn_count)
            .await
    }

    pub async fn restore_session_view_tail_timed(
        &self,
        workspace_path: &Path,
        session_id: &str,
        tail_turn_count: usize,
    ) -> OpenBitFunResult<(
        Session,
        Vec<crate::service::session::DialogTurnData>,
        usize,
        crate::agentic::session::session_manager::SessionViewRestoreTiming,
    )> {
        self.session_manager
            .restore_session_view_tail_timed(workspace_path, session_id, tail_turn_count)
            .await
    }

    pub async fn restore_session_view_from_storage_path_tail_timed(
        &self,
        session_storage_path: &Path,
        session_id: &str,
        tail_turn_count: usize,
    ) -> OpenBitFunResult<(
        Session,
        Vec<crate::service::session::DialogTurnData>,
        usize,
        crate::agentic::session::session_manager::SessionViewRestoreTiming,
    )> {
        self.session_manager
            .restore_session_view_from_storage_path_tail_timed(
                session_storage_path,
                session_id,
                tail_turn_count,
            )
            .await
    }

    pub async fn restore_internal_session_view(
        &self,
        workspace_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<(Session, Vec<crate::service::session::DialogTurnData>)> {
        self.session_manager
            .restore_internal_session_view(workspace_path, session_id)
            .await
    }

    pub async fn restore_internal_session_view_timed(
        &self,
        workspace_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<(
        Session,
        Vec<crate::service::session::DialogTurnData>,
        crate::agentic::session::session_manager::SessionViewRestoreTiming,
    )> {
        self.session_manager
            .restore_internal_session_view_timed(workspace_path, session_id)
            .await
    }

    pub async fn restore_internal_session_view_for_workspace_timed(
        &self,
        request: SessionStoragePathRequest,
        session_id: &str,
    ) -> OpenBitFunResult<(
        Session,
        Vec<crate::service::session::DialogTurnData>,
        crate::agentic::session::session_manager::SessionViewRestoreTiming,
    )> {
        self.session_manager
            .restore_internal_session_view_for_workspace_timed(request, session_id)
            .await
    }

    pub async fn restore_internal_session_view_from_storage_path_timed(
        &self,
        session_storage_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<(
        Session,
        Vec<crate::service::session::DialogTurnData>,
        crate::agentic::session::session_manager::SessionViewRestoreTiming,
    )> {
        self.session_manager
            .restore_internal_session_view_from_storage_path_timed(session_storage_path, session_id)
            .await
    }

    pub async fn restore_internal_session_view_tail(
        &self,
        workspace_path: &Path,
        session_id: &str,
        tail_turn_count: usize,
    ) -> OpenBitFunResult<(Session, Vec<crate::service::session::DialogTurnData>, usize)> {
        self.session_manager
            .restore_internal_session_view_tail(workspace_path, session_id, tail_turn_count)
            .await
    }

    pub async fn restore_internal_session_view_tail_timed(
        &self,
        workspace_path: &Path,
        session_id: &str,
        tail_turn_count: usize,
    ) -> OpenBitFunResult<(
        Session,
        Vec<crate::service::session::DialogTurnData>,
        usize,
        crate::agentic::session::session_manager::SessionViewRestoreTiming,
    )> {
        self.session_manager
            .restore_internal_session_view_tail_timed(workspace_path, session_id, tail_turn_count)
            .await
    }

    pub async fn restore_internal_session_view_from_storage_path_tail_timed(
        &self,
        session_storage_path: &Path,
        session_id: &str,
        tail_turn_count: usize,
    ) -> OpenBitFunResult<(
        Session,
        Vec<crate::service::session::DialogTurnData>,
        usize,
        crate::agentic::session::session_manager::SessionViewRestoreTiming,
    )> {
        self.session_manager
            .restore_internal_session_view_from_storage_path_tail_timed(
                session_storage_path,
                session_id,
                tail_turn_count,
            )
            .await
    }

    /// List all sessions
    pub async fn list_sessions(
        &self,
        workspace_path: &Path,
    ) -> OpenBitFunResult<Vec<SessionSummary>> {
        self.session_manager.list_sessions(workspace_path).await
    }

    /// Get a best-effort message view for a session.
    pub async fn get_messages(&self, session_id: &str) -> OpenBitFunResult<Vec<Message>> {
        self.session_manager.get_messages(session_id).await
    }

    /// Get a paginated best-effort message view for a session.
    pub async fn get_messages_paginated(
        &self,
        session_id: &str,
        limit: usize,
        before_message_id: Option<&str>,
    ) -> OpenBitFunResult<(Vec<Message>, bool)> {
        self.session_manager
            .get_messages_paginated(session_id, limit, before_message_id)
            .await
    }

    /// Generate session title
    ///
    /// Use AI to generate a concise and accurate session title based on user message content.
    /// Also persists the title to the session backend. Callers that go through
    /// `start_dialog_turn` do NOT need to call this separately — first-message
    /// title generation is handled automatically inside `start_dialog_turn`.
    pub async fn generate_session_title(
        &self,
        session_id: &str,
        user_message: &str,
        max_length: Option<usize>,
    ) -> OpenBitFunResult<String> {
        self.generate_session_title_with_context(session_id, user_message, None, max_length, false)
            .await
    }

    pub async fn generate_session_title_with_context(
        &self,
        session_id: &str,
        user_message: &str,
        assistant_reply: Option<&str>,
        max_length: Option<usize>,
        force_ai: bool,
    ) -> OpenBitFunResult<String> {
        self.ensure_session_runtime_ownership(session_id, None)?;
        let allow_ai = force_ai || is_ai_session_title_generation_enabled().await;
        let resolved = self
            .session_manager
            .resolve_session_title_with_context(
                Some(session_id),
                user_message,
                assistant_reply,
                max_length,
                allow_ai,
                None,
            )
            .await;

        self.session_manager
            .update_session_title(session_id, &resolved.title)
            .await?;

        let event = AgenticEvent::SessionTitleGenerated {
            session_id: session_id.to_string(),
            title: resolved.title.clone(),
            method: resolved.method.as_str().to_string(),
        };
        self.emit_event(event).await;

        debug!(
            "Session title generation event sent: session_id={}, title={}",
            session_id, resolved.title
        );

        Ok(resolved.title)
    }

    /// Generate a title for an external/ACP or unloaded historical session using global/project AI config.
    pub async fn generate_title_text_for_external_session(
        &self,
        session_id: &str,
        user_message: &str,
        assistant_reply: Option<&str>,
        max_length: Option<usize>,
        workspace_id: Option<&str>,
        force_ai: bool,
    ) -> (String, String) {
        let allow_ai = force_ai || is_ai_session_title_generation_enabled().await;
        let resolved = self
            .session_manager
            .resolve_session_title_with_context(
                None,
                user_message,
                assistant_reply,
                max_length,
                allow_ai,
                workspace_id,
            )
            .await;

        let event = AgenticEvent::SessionTitleGenerated {
            session_id: session_id.to_string(),
            title: resolved.title.clone(),
            method: resolved.method.as_str().to_string(),
        };
        self.emit_event(event).await;

        (resolved.title, resolved.method.as_str().to_string())
    }

    pub async fn is_externally_projected_session(
        &self,
        storage_path: &Path,
        session_id: &str,
    ) -> OpenBitFunResult<bool> {
        let metadata = self
            .session_manager
            .persistence_manager()
            .load_session_metadata(storage_path, session_id)
            .await?;
        Ok(metadata
            .as_ref()
            .and_then(|metadata| metadata.custom_metadata.as_ref())
            .and_then(|custom| custom.get(SESSION_PROVIDER_METADATA_KEY))
            .and_then(serde_json::Value::as_str)
            == Some(SESSION_PROVIDER_ACP))
    }

    pub async fn update_persisted_session_title(
        &self,
        storage_path: &Path,
        session_id: &str,
        title: &str,
        user_edited: bool,
        emit_event: bool,
    ) -> OpenBitFunResult<String> {
        let normalized = title.trim().to_string();
        if normalized.is_empty() {
            return Err(OpenBitFunError::validation(
                "Session title must not be empty".to_string(),
            ));
        }

        let last_active_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        self.session_manager
            .persistence_manager()
            .update_session_title_metadata(
                storage_path,
                session_id,
                &normalized,
                last_active_at,
                user_edited,
            )
            .await?;

        if emit_event {
            self.emit_event(AgenticEvent::SessionTitleGenerated {
                session_id: session_id.to_string(),
                title: normalized.clone(),
                method: if user_edited { "manual" } else { "ai" }.to_string(),
            })
            .await;
        }

        Ok(normalized)
    }

    pub async fn update_session_title(
        &self,
        session_id: &str,
        title: &str,
    ) -> OpenBitFunResult<String> {
        self.ensure_session_runtime_ownership(session_id, None)?;
        let normalized = title.trim().to_string();
        if normalized.is_empty() {
            return Err(OpenBitFunError::validation(
                "Session title must not be empty".to_string(),
            ));
        }

        self.session_manager
            .update_session_title(session_id, &normalized)
            .await?;

        self.emit_event(AgenticEvent::SessionTitleGenerated {
            session_id: session_id.to_string(),
            title: normalized.clone(),
            method: "manual".to_string(),
        })
        .await;

        Ok(normalized)
    }

    pub async fn update_session_mode(
        &self,
        session_id: &str,
        mode_id: &str,
    ) -> OpenBitFunResult<()> {
        self.update_session_mode_with_route(session_id, mode_id, None)
            .await
    }

    pub(super) async fn update_session_mode_with_route(
        &self,
        session_id: &str,
        mode_id: &str,
        expected_route_key: Option<&str>,
    ) -> OpenBitFunResult<()> {
        self.ensure_session_runtime_ownership(session_id, None)?;
        let mode_id = mode_id.trim();
        if mode_id.is_empty() {
            return Err(OpenBitFunError::Validation(
                "Session mode must not be empty".to_string(),
            ));
        }

        let session = self
            .session_manager
            .get_session(session_id)
            .ok_or_else(|| OpenBitFunError::NotFound(format!("Session not found: {session_id}")))?;
        let workspace = Self::build_workspace_binding(&session.config).await;
        let external_sources_supported = workspace
            .as_ref()
            .is_some_and(|workspace| !workspace.is_remote());
        let binding = Self::resolve_primary_agent_for_workspace(
            mode_id,
            session.config.workspace_id.as_deref(),
            external_sources_supported,
            None,
            expected_route_key,
        )
        .await?;

        self.session_manager
            .update_session_agent_binding(
                session_id,
                mode_id,
                binding.route_owner,
                binding.route_key,
            )
            .await
    }

    /// Update the session-level prompt-cache guard mode for the latest
    /// scheduler-accepted user submission.
    pub async fn update_last_submitted_agent_type(
        &self,
        session_id: &str,
        agent_type: &str,
    ) -> OpenBitFunResult<()> {
        self.ensure_session_runtime_ownership(session_id, None)?;
        let normalized = Self::normalize_agent_type(agent_type);
        self.session_manager
            .update_last_submitted_agent_type(session_id, &normalized)
            .await
    }
}

pub(super) async fn is_ai_session_title_generation_enabled() -> bool {
    match crate::service::config::get_global_config_service().await {
        Ok(service) => service
            .get_config::<bool>(Some("app.ai_experience.enable_session_title_generation"))
            .await
            .unwrap_or(true),
        Err(_) => true,
    }
}

pub(super) async fn new_session_memory_mode_from_global_config() -> SessionMemoryMode {
    match crate::service::config::get_global_config_service().await {
        Ok(service) => {
            if service
                .get_config(None)
                .await
                .map(|config: crate::service::config::types::GlobalConfig| {
                    config.memories.generate_memories
                })
                .unwrap_or(true)
            {
                SessionMemoryMode::Enabled
            } else {
                SessionMemoryMode::Disabled
            }
        }
        Err(_) => SessionMemoryMode::Enabled,
    }
}

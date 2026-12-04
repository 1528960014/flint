//! Session agent and model selection, bindings, and model ports.

use super::runtime_ports::runtime_port_error_preserving_message;
use super::{ensure_session_accepts_conversation, ConversationCoordinator};
use crate::agentic::agents::{get_agent_registry, ExternalSubagentModelBinding};
use crate::agentic::core::{
    Session, SessionAgentRouteOwner, SessionConfig, SessionKind, SessionModelBindingPolicy,
};
use crate::agentic::WorkspaceBinding;
use crate::service::config::get_global_config_service;
use crate::service::config::global::GlobalConfigManager;
use crate::service::config::types::{model_runtime_binding_fingerprint, AIConfig};
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use log::info;
#[cfg(feature = "external-sources")]
use log::warn;
use openbitfun_config_contracts::model_pool::{AgentModelSelection, AgentModelSelections};
use openbitfun_core_types::model_pool::ModelSelection;
use std::path::Path;

fn trimmed_model_id(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

pub(super) fn apply_session_model_target(config: &mut SessionConfig, selection: ModelSelection) {
    config.model_pool_binding = None;
    config.model_pool_selection_revision = 0;
    match selection {
        ModelSelection::Model { model_ref } => {
            config.model_id = Some(model_ref);
            config.model_pool_id = None;
            if config.model_binding_policy == SessionModelBindingPolicy::Pool {
                config.model_binding_policy = SessionModelBindingPolicy::Mutable;
            }
        }
        ModelSelection::Pool { pool_id } => {
            config.model_id = None;
            config.model_pool_id = Some(pool_id);
            config.model_binding_policy = SessionModelBindingPolicy::Pool;
            config.reasoning_preset = None;
        }
    }
}

pub(super) fn snapshot_normal_session_model(
    config: &mut SessionConfig,
    defaults: &AgentModelSelections,
) -> OpenBitFunResult<()> {
    if config.model_pool_id.is_some() {
        return Ok(());
    }
    let explicit = trimmed_model_id(config.model_id.as_deref())
        .filter(|id| !id.eq_ignore_ascii_case("auto") && !id.eq_ignore_ascii_case("default"));
    let selection = match explicit {
        Some(model_ref) => ModelSelection::Model { model_ref },
        None => defaults.mode.clone(),
    };
    apply_session_model_target(config, selection);
    Ok(())
}

/// Apply an external primary profile's fixed model as a creation-time default.
/// An explicit user selection always wins; inherited bindings continue through
/// the existing product default path.
pub(super) fn apply_primary_agent_model_default(
    config: &mut SessionConfig,
    binding: Option<&ExternalSubagentModelBinding>,
) {
    let has_explicit_model = config
        .model_id
        .as_deref()
        .map(str::trim)
        .is_some_and(|model_id| {
            !model_id.is_empty()
                && !model_id.eq_ignore_ascii_case("auto")
                && !model_id.eq_ignore_ascii_case("default")
        });
    if has_explicit_model {
        return;
    }

    if let Some(model_id) = binding.and_then(ExternalSubagentModelBinding::fixed_model_id) {
        config.model_id = Some(model_id.to_string());
    }
}

#[cfg(test)]
tokio::task_local! {
    pub(super) static TEST_AGENT_MODEL_DEFAULTS: AgentModelSelections;
}

pub(super) async fn normalize_model_selection(model_id: &str) -> OpenBitFunResult<String> {
    let requested_model_id = model_id.trim();
    match requested_model_id {
        // Upgrade-only compatibility for clients predating removal of the
        // Auto model selector. Current catalogs expose only `primary`/`fast`.
        "" | "auto" | "default" => Ok("primary".to_string()),
        "primary" | "fast" => Ok(requested_model_id.to_string()),
        model_config_id => {
            #[cfg(test)]
            if let Ok(ai_config) =
                crate::agentic::session::session_manager::TEST_MODEL_RESOLUTION_AI_CONFIG
                    .try_with(Clone::clone)
            {
                return ai_config
                    .resolve_model_reference(model_config_id)
                    .ok_or_else(|| {
                        OpenBitFunError::Validation(format!(
                            "Unknown or disabled model configuration ID: {model_config_id}"
                        ))
                    });
            }
            let config_service = get_global_config_service().await.map_err(|error| {
                OpenBitFunError::AIClient(format!(
                    "Failed to load AI configuration for model update: {error}"
                ))
            })?;
            let ai_config: crate::service::config::types::AIConfig = config_service
                .get_config(Some("ai"))
                .await
                .map_err(|error| {
                    OpenBitFunError::AIClient(format!(
                        "Failed to read AI configuration for model update: {error}"
                    ))
                })?;
            ai_config
                .resolve_model_reference(model_config_id)
                .ok_or_else(|| {
                    OpenBitFunError::Validation(format!(
                        "Unknown or disabled model configuration ID: {model_config_id}"
                    ))
                })
        }
    }
}

pub(super) fn resolve_approved_immutable_model_binding(
    binding: &ExternalSubagentModelBinding,
    parent_model_selection: Option<&str>,
    ai_config: &AIConfig,
) -> OpenBitFunResult<(String, String)> {
    let (model_id, expected_fingerprint) = match binding {
        ExternalSubagentModelBinding::Fixed {
            model_id,
            configuration_fingerprint,
        } => (model_id.clone(), Some(configuration_fingerprint.as_str())),
        ExternalSubagentModelBinding::InheritParent => {
            let parent_model_selection = parent_model_selection
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    OpenBitFunError::Validation(
                        "Approved inherited subagent model has no parent model selection"
                            .to_string(),
                    )
                })?;
            (
                ai_config
                    .resolve_model_selection(parent_model_selection)
                    .ok_or_else(|| {
                        OpenBitFunError::Validation(format!(
                            "Parent model selection is unknown or disabled: {parent_model_selection}"
                        ))
                    })?,
                None,
            )
        }
    };
    let model = ai_config
        .models
        .iter()
        .find(|model| model.enabled && model.id == model_id)
        .ok_or_else(|| {
            OpenBitFunError::Validation(format!(
                "Approved subagent model configuration is unknown or disabled: {model_id}"
            ))
        })?;
    let fingerprint = model_runtime_binding_fingerprint(model);
    if expected_fingerprint.is_some_and(|expected| expected != fingerprint) {
        return Err(OpenBitFunError::Validation(
            "Approved subagent model configuration changed; review the external agent again"
                .to_string(),
        ));
    }
    Ok((model_id, fingerprint))
}

pub(super) fn inherit_matching_parent_workspace_binding(
    parent_config: &SessionConfig,
    child_config: &mut SessionConfig,
) {
    if parent_config.workspace_id.is_none()
        || parent_config.workspace_id != child_config.workspace_id
    {
        return;
    }
    child_config.workspace_path = parent_config.workspace_path.clone();
    child_config.project_workspace_id = parent_config.project_workspace_id.clone();
    child_config.project_workspace_path = parent_config.project_workspace_path.clone();
    child_config.execution_target = parent_config.execution_target.clone();
    child_config.workspace_id = parent_config.workspace_id.clone();
    child_config.workspace_kind = parent_config.workspace_kind.clone();
    child_config.remote_connection_id = parent_config.remote_connection_id.clone();
    child_config.remote_ssh_host = parent_config.remote_ssh_host.clone();
}

#[cfg(test)]
pub(super) fn resolve_subagent_model_selection(
    explicit_model_id: Option<&str>,
    configured_selection: &crate::service::config::SubagentModelSelection,
    parent_model_id: Option<&str>,
) -> OpenBitFunResult<String> {
    match resolve_subagent_model_target(
        explicit_model_id,
        &configured_selection.clone().into(),
        trimmed_model_id(parent_model_id).map(|model_ref| ModelSelection::Model { model_ref }),
    )? {
        ModelSelection::Model { model_ref } => Ok(model_ref),
        ModelSelection::Pool { .. } => unreachable!("legacy fixture has no pool selections"),
    }
}

pub(super) fn resolve_subagent_model_target(
    explicit: Option<&str>,
    configured: &AgentModelSelection,
    parent: Option<ModelSelection>,
) -> OpenBitFunResult<ModelSelection> {
    if let Some(model_ref) = trimmed_model_id(explicit) {
        return Ok(ModelSelection::Model { model_ref });
    }
    match configured {
        AgentModelSelection::Model { model_ref } => trimmed_model_id(Some(model_ref))
            .map(|model_ref| ModelSelection::Model { model_ref })
            .ok_or_else(|| {
                OpenBitFunError::validation("Configured subagent model must not be empty")
            }),
        AgentModelSelection::Pool { pool_id } => Ok(ModelSelection::Pool {
            pool_id: pool_id.clone(),
        }),
        AgentModelSelection::Inherit => parent.ok_or_else(|| {
            OpenBitFunError::validation("Parent session has no model selection to inherit")
        }),
    }
}

impl ConversationCoordinator {
    pub(super) async fn resolve_primary_agent_for_workspace(
        agent_type: &str,
        workspace_id: Option<&str>,
        external_sources_supported: bool,
        expected_owner: Option<SessionAgentRouteOwner>,
        expected_route_key: Option<&str>,
    ) -> OpenBitFunResult<crate::agentic::agents::ExternalPrimaryAgentTurnBinding> {
        let external_sources_supported =
            cfg!(feature = "external-sources") && external_sources_supported;
        let registry = get_agent_registry();
        registry.load_custom_agents(workspace_id).await;
        let local_binding = registry.resolve_primary_agent_for_turn_with_route(
            agent_type,
            workspace_id,
            false,
            expected_owner,
            expected_route_key,
        );

        if !external_sources_supported {
            return local_binding.ok_or_else(|| {
                OpenBitFunError::Validation(format!("Unknown session mode: {agent_type}"))
            });
        }

        #[cfg(feature = "external-sources")]
        if let Err(error) =
            crate::external_sources::ensure_external_source_workspace_snapshot(workspace_id).await
        {
            if let Some(external_binding) = registry.resolve_primary_agent_for_turn_with_route(
                agent_type,
                workspace_id,
                true,
                expected_owner,
                expected_route_key,
            ) {
                warn!(
                    "External agent source discovery failed; continuing with the existing resolved route: agent_type={}, route_owner={:?}, error_category={}",
                    agent_type,
                    external_binding.route_owner,
                    crate::external_sources::external_integration_error_code(&error),
                );
                return Ok(external_binding);
            }
            if expected_owner == Some(SessionAgentRouteOwner::External)
                || registry.is_external_subagent_route(agent_type, workspace_id)
            {
                return Err(OpenBitFunError::Validation(format!(
                    "candidate_unavailable: external main agent {agent_type} could not be refreshed"
                )));
            }
            if let Some(local_binding) = local_binding {
                warn!(
                    "External agent source discovery failed; continuing with local mode: agent_type={}, error_category={}",
                    agent_type,
                    crate::external_sources::external_integration_error_code(&error),
                );
                return Ok(local_binding);
            }
            return Err(OpenBitFunError::Service(format!(
                "External agent source discovery failed: {error}"
            )));
        }

        registry
            .resolve_primary_agent_for_turn_with_route(
                agent_type,
                workspace_id,
                true,
                expected_owner,
                expected_route_key,
            )
            .ok_or_else(|| {
                if expected_owner == Some(SessionAgentRouteOwner::External)
                    || registry.is_external_subagent_route(agent_type, workspace_id)
                {
                    OpenBitFunError::Validation(format!(
                        "candidate_unavailable: external main agent {agent_type} changed before the turn could start"
                    ))
                } else {
                    OpenBitFunError::Validation(format!("Unknown session mode: {agent_type}"))
                }
            })
    }

    pub(super) async fn resolve_session_agent_for_turn(
        session: &Session,
        agent_type: &str,
        workspace: &Option<WorkspaceBinding>,
    ) -> OpenBitFunResult<crate::agentic::agents::ExternalPrimaryAgentTurnBinding> {
        ensure_session_accepts_conversation(session)?;
        if session.kind == SessionKind::Subagent
            && Self::normalize_agent_type(agent_type)
                .eq_ignore_ascii_case(&Self::normalize_agent_type(&session.agent_type))
            && session.config.agent_route_owner == SessionAgentRouteOwner::Local
        {
            // An existing reusable child keeps its delegated identity. Resolving
            // it as a new main-session mode rejects GeneralPurpose/Explore and
            // may instead follow a newly installed same-name external route.
            let registry = get_agent_registry();
            registry
                .load_custom_agents(session.config.workspace_id.as_deref())
                .await;
            return registry
                .resolve_local_agent_for_subagent_turn(
                    &session.agent_type,
                    session.config.workspace_id.as_deref(),
                    session.config.agent_route_key.as_deref(),
                )
                .ok_or_else(|| {
                    OpenBitFunError::Validation(format!(
                        "candidate_unavailable: saved local subagent {} is unavailable or its source changed",
                        session.agent_type
                    ))
                });
        }
        let external_sources_supported = workspace
            .as_ref()
            .is_some_and(|workspace| !workspace.is_remote());
        let expected_owner = agent_type
            .eq_ignore_ascii_case(&session.agent_type)
            .then_some(session.config.agent_route_owner);
        let expected_route_key = agent_type
            .eq_ignore_ascii_case(&session.agent_type)
            .then(|| session.config.agent_route_key.as_deref())
            .flatten();
        Self::resolve_primary_agent_for_workspace(
            agent_type,
            session.config.workspace_id.as_deref(),
            external_sources_supported,
            expected_owner,
            expected_route_key,
        )
        .await
    }

    pub async fn update_session_model(
        &self,
        session_id: &str,
        model_id: &str,
    ) -> OpenBitFunResult<()> {
        self.update_session_model_selection(session_id, model_id, None)
            .await
    }

    pub async fn retry_model_pool_member(&self, model_id: &str) -> OpenBitFunResult<()> {
        self.execution_engine
            .model_pools
            .retry_member(model_id)
            .await
    }

    pub async fn model_pool_statuses(
        &self,
        pool_id: &str,
    ) -> OpenBitFunResult<Vec<openbitfun_core_types::model_pool::ModelPoolMemberStatus>> {
        self.execution_engine.model_pools.statuses(pool_id).await
    }

    pub async fn update_session_model_selection(
        &self,
        session_id: &str,
        model_id: &str,
        reasoning_preset: Option<&str>,
    ) -> OpenBitFunResult<()> {
        self.update_session_model_selection_with_routing(
            session_id,
            model_id,
            reasoning_preset,
            None,
        )
        .await
    }

    pub async fn update_session_model_selection_with_routing(
        &self,
        session_id: &str,
        model_id: &str,
        reasoning_preset: Option<&str>,
        routing_mode: Option<&str>,
    ) -> OpenBitFunResult<()> {
        self.ensure_session_runtime_ownership(session_id, None)?;
        let normalized_model_id = normalize_model_selection(model_id).await?;

        self.session_manager
            .update_session_model_selection_with_routing(
                session_id,
                &normalized_model_id,
                reasoning_preset,
                routing_mode,
            )
            .await?;

        info!(
            "Coordinator updated session model: session_id={}, model_id={}, reasoning_preset={:?}",
            session_id, normalized_model_id, reasoning_preset
        );

        Ok(())
    }

    /// A selector mutation can edit a historical header without admitting a
    /// runtime session. Ownership is checked against the persisted binding
    /// while the session mutation and writer permits are held.
    pub(crate) async fn update_session_model_selection_from_storage_path(
        &self,
        storage_path: &Path,
        session_id: &str,
        model_id: &str,
        reasoning_preset: Option<&str>,
        include_internal: bool,
    ) -> OpenBitFunResult<Session> {
        self.update_session_model_selection_from_storage_path_with_routing(
            storage_path,
            session_id,
            model_id,
            reasoning_preset,
            None,
            include_internal,
        )
        .await
    }

    pub(crate) async fn update_session_model_selection_from_storage_path_with_routing(
        &self,
        storage_path: &Path,
        session_id: &str,
        model_id: &str,
        reasoning_preset: Option<&str>,
        routing_mode: Option<&str>,
        include_internal: bool,
    ) -> OpenBitFunResult<Session> {
        let model_id = normalize_model_selection(model_id).await?;
        self.session_manager
            .update_session_model_selection_in_storage_with_routing(
                Some(storage_path),
                session_id,
                &model_id,
                reasoning_preset,
                routing_mode,
                include_internal,
                |session| {
                    let workspace = session.config.workspace_path.as_deref().ok_or_else(|| {
                        OpenBitFunError::Validation(format!(
                            "Session workspace_path is missing: {session_id}"
                        ))
                    })?;
                    self.ensure_runtime_ownership(
                        Path::new(workspace),
                        session.config.remote_connection_id.as_deref(),
                        session.config.remote_ssh_host.as_deref(),
                    )
                },
            )
            .await
    }

    pub(super) async fn agent_model_defaults() -> OpenBitFunResult<AgentModelSelections> {
        #[cfg(test)]
        if let Ok(defaults) = TEST_AGENT_MODEL_DEFAULTS.try_with(|defaults| defaults.clone()) {
            return Ok(defaults);
        }

        let Ok(config_service) = GlobalConfigManager::get_service().await else {
            return Ok(AgentModelSelections::default());
        };

        config_service
            .get_config(Some("ai.agent_model_selections"))
            .await
    }

    fn parent_model_selection(
        &self,
        parent_session_id: &str,
        defaults: &AgentModelSelections,
    ) -> OpenBitFunResult<String> {
        let parent_session = self
            .session_manager
            .get_session(parent_session_id)
            .ok_or_else(|| {
                OpenBitFunError::NotFound(format!(
                    "Parent session not found: {}",
                    parent_session_id
                ))
            })?;

        if parent_session.config.model_binding_policy == SessionModelBindingPolicy::Pool {
            return parent_session
                .config
                .model_pool_binding
                .as_ref()
                .map(|binding| binding.model_id.clone())
                .ok_or_else(|| {
                    OpenBitFunError::validation(
                        "Parent model pool has no accepted member to inherit",
                    )
                });
        }
        trimmed_model_id(parent_session.config.model_id.as_deref())
            .or_else(|| {
                trimmed_model_id(Some(match &defaults.mode {
                    ModelSelection::Model { model_ref } => model_ref.as_str(),
                    ModelSelection::Pool { .. } => "",
                }))
            })
            .ok_or_else(|| {
                OpenBitFunError::Validation(format!(
                    "Parent session has no model selection: {}",
                    parent_session_id
                ))
            })
    }

    pub(super) fn parent_model_target(
        &self,
        parent_session_id: &str,
        defaults: &AgentModelSelections,
    ) -> OpenBitFunResult<ModelSelection> {
        let session = self
            .session_manager
            .get_session(parent_session_id)
            .ok_or_else(|| {
                OpenBitFunError::NotFound(format!("Session not found: {parent_session_id}"))
            })?;
        Self::model_target_from_config(&session.config, defaults)
    }

    pub(super) fn model_target_from_config(
        config: &SessionConfig,
        defaults: &AgentModelSelections,
    ) -> OpenBitFunResult<ModelSelection> {
        if let Some(pool_id) = &config.model_pool_id {
            return Ok(ModelSelection::Pool {
                pool_id: pool_id.clone(),
            });
        }
        if let Some(model_ref) = trimmed_model_id(config.model_id.as_deref()) {
            return Ok(ModelSelection::Model { model_ref });
        }
        Ok(defaults.mode.clone())
    }

    pub(super) async fn normalize_model_target(
        selection: ModelSelection,
    ) -> OpenBitFunResult<ModelSelection> {
        match selection {
            ModelSelection::Model { model_ref } => Ok(ModelSelection::Model {
                model_ref: normalize_model_selection(&model_ref).await?,
            }),
            ModelSelection::Pool { pool_id } => {
                let service = get_global_config_service().await?;
                let pool = service.model_pool_store().await.get(&pool_id).await?;
                if pool.member_model_ids.is_empty() {
                    return Err(OpenBitFunError::validation("Selected model pool is empty"));
                }
                Ok(ModelSelection::Pool { pool_id })
            }
        }
    }

    pub(super) async fn resolve_fresh_subagent_model_target(
        &self,
        explicit_model_id: Option<&str>,
        inherit_parent_model: bool,
        agent_type: &str,
        parent_session_id: &str,
    ) -> OpenBitFunResult<ModelSelection> {
        let defaults = Self::agent_model_defaults().await?;
        let parent = self.parent_model_target(parent_session_id, &defaults)?;
        let configured = if inherit_parent_model {
            AgentModelSelection::Inherit
        } else {
            let parent_session = self
                .session_manager
                .get_session(parent_session_id)
                .ok_or_else(|| {
                    OpenBitFunError::NotFound(format!("Session not found: {parent_session_id}"))
                })?;
            let configured_selection = get_agent_registry()
                .get_explicit_subagent_model_selection(
                    agent_type,
                    parent_session.config.workspace_id.as_deref(),
                )
                .map(AgentModelSelection::from)
                .or_else(|| {
                    defaults.subagents.builtin.get(agent_type).cloned()
                })
                .unwrap_or_else(|| {
                    if agent_type == "Explore" {
                        AgentModelSelection::Inherit
                    } else {
                        defaults.subagents.default.clone()
                    }
                });
            configured_selection
        };
        let target = resolve_subagent_model_target(
            if inherit_parent_model {
                None
            } else {
                explicit_model_id
            },
            &configured,
            Some(parent),
        )?;
        Self::normalize_model_target(target).await
    }

    pub(super) async fn resolve_approved_external_model_binding(
        &self,
        binding: &ExternalSubagentModelBinding,
        parent_session_id: &str,
    ) -> OpenBitFunResult<(String, String)> {
        let config_service = get_global_config_service().await.map_err(|error| {
            OpenBitFunError::AIClient(format!(
                "Failed to load AI configuration for approved subagent binding: {error}"
            ))
        })?;
        let ai_config: AIConfig = config_service
            .get_config(Some("ai"))
            .await
            .map_err(|error| {
                OpenBitFunError::AIClient(format!(
                    "Failed to read AI configuration for approved subagent binding: {error}"
                ))
            })?;
        let parent_model_selection =
            if matches!(binding, ExternalSubagentModelBinding::InheritParent) {
                let defaults = Self::agent_model_defaults().await?;
                Some(self.parent_model_selection(parent_session_id, &defaults)?)
            } else {
                None
            };
        resolve_approved_immutable_model_binding(
            binding,
            parent_model_selection.as_deref(),
            &ai_config,
        )
    }
}

#[async_trait::async_trait]
impl openbitfun_runtime_ports::AgentSessionModelPort for ConversationCoordinator {
    async fn update_session_model_target(
        &self,
        session_id: &str,
        selection: openbitfun_core_types::model_pool::ModelSelection,
    ) -> openbitfun_runtime_ports::PortResult<openbitfun_core_types::model_pool::SessionModelTarget>
    {
        let session = self
            .session_manager
            .update_session_model_target(session_id, &selection)
            .await
            .map_err(runtime_port_error_preserving_message)?;
        // The running Turn retains its captured choice. New Turns use this
        // explicit selection; stale binding publication is fenced by the owner.
        Ok(openbitfun_core_types::model_pool::SessionModelTarget {
            session_id: session.session_id,
            selection,
            reasoning_preset: session.config.reasoning_preset,
            binding: session.config.model_pool_binding,
        })
    }

    async fn get_session_model_target(
        &self,
        session_id: &str,
    ) -> openbitfun_runtime_ports::PortResult<openbitfun_core_types::model_pool::SessionModelTarget>
    {
        let session = self
            .session_manager
            .get_session(session_id)
            .ok_or_else(|| {
                runtime_port_error_preserving_message(OpenBitFunError::NotFound(format!(
                    "Session not found: {session_id}"
                )))
            })?;
        Ok(crate::agentic::session::session_model_target(session))
    }

    async fn update_session_model(
        &self,
        request: openbitfun_runtime_ports::AgentSessionModelUpdateRequest,
    ) -> openbitfun_runtime_ports::PortResult<()> {
        self.update_session_model(&request.session_id, &request.model_id)
            .await
            .map_err(runtime_port_error_preserving_message)
    }

    async fn update_session_model_selection(
        &self,
        request: openbitfun_runtime_ports::AgentSessionModelSelectionUpdateRequest,
    ) -> openbitfun_runtime_ports::PortResult<()> {
        self.update_session_model_selection_with_routing(
            &request.session_id,
            &request.selection.model_id,
            request.selection.reasoning_preset.as_deref(),
            request.selection.routing_mode.as_deref(),
        )
        .await
        .map_err(runtime_port_error_preserving_message)
    }
}

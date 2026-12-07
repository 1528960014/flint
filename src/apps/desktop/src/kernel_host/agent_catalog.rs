//! Zero-`agent-runtime` Desktop Agent & Subagent Catalog backed directly by
//! `flint-harness` presets, portable `.md` custom agent definitions
//! (`openbitfun-agent-runtime/definition-contracts`), `ConfigService`, and
//! `WorkspaceService`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use flint_harness::{builtin_subagent_specs, HarnessRegistry, StandardPresetOptions};
use openbitfun_agent_runtime::agents::{
    mode_config_profile_label, mode_config_profile_member_mode_ids, mode_presentation_rank,
    resolve_mode_config_profile_id, resolve_subagent_availability,
    resolve_subagent_default_enabled, subagent_source_kind, SubAgentSource, SubagentListScope,
    SubagentOverrideLayers, SubagentOverrideState, SubagentQueryContext, SubagentStateReason,
    SubagentVisibilityPolicy, SubagentVisibilitySummary,
};
use openbitfun_agent_runtime::custom_agent::{
    custom_agent_model_or_default, custom_agent_save_markdown_file, load_custom_agent_definitions,
    CustomAgentDefinition, CustomAgentDiscoveryRoots, CustomAgentKind, CustomAgentLevel,
    LoadedCustomAgentDefinition,
};
use openbitfun_agent_runtime::prompt::UserContextPolicy;
use openbitfun_core::service::config::agent_profile_project_store::{
    load_project_agent_profiles_document_local, save_project_agent_profiles_document_local,
    set_project_subagent_override_state,
};
use openbitfun_core::service::config::types::{
    AgentSubagentOverrideConfig, AgentSubagentOverrideState, GlobalConfig,
    ParentSubagentOverrideConfig,
};
use openbitfun_core::service::config::ConfigService;
use openbitfun_core::service::workspace::WorkspaceService;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentSource {
    Builtin,
    Project,
    User,
    External,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CustomSubagentKind {
    User,
    Project,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomAgentDetail {
    pub agent_id: String,
    pub kind: String,
    pub name: String,
    pub description: String,
    pub prompt: String,
    pub tools: Vec<String>,
    pub readonly: bool,
    pub review: bool,
    pub model: String,
    pub path: String,
    pub user_context_policy: Vec<String>,
    /// `"user"` or `"project"`
    pub level: String,
}

pub type CustomSubagentDetail = CustomAgentDetail;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub key: String,
    pub id: String,
    pub name: String,
    pub description: String,
    pub is_readonly: bool,
    pub is_review: bool,
    pub tool_count: usize,
    pub default_tools: Vec<String>,
    pub prompt_cache_scope_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_profile_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_profile_label: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub config_profile_member_mode_ids: Vec<String>,
    #[serde(default)]
    pub default_enabled: bool,
    #[serde(default = "default_true")]
    pub effective_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub override_state: Option<SubagentOverrideState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_reason: Option<SubagentStateReason>,
    pub source: AgentSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent_source: Option<SubAgentSource>,
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_is_explicit: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub visibility: Option<SubagentVisibilitySummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_provider_label: Option<String>,
    #[serde(default = "default_true")]
    pub supports_follow_up: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone)]
pub struct CustomSubagentConfig {
    pub model: String,
    pub model_is_explicit: bool,
}

#[derive(Debug, Clone)]
struct CustomEntry {
    path: PathBuf,
    definition: CustomAgentDefinition,
}

pub struct DesktopAgentCatalog {
    config_service: Arc<ConfigService>,
    workspace_service: Arc<WorkspaceService>,
    /// User-level custom agents (modes & subagents), keyed by lowercase id.
    user_custom: RwLock<HashMap<String, CustomEntry>>,
    /// Project-level custom subagents keyed by workspace_id -> (lowercase id -> entry).
    project_custom: RwLock<HashMap<String, HashMap<String, CustomEntry>>>,
}

impl DesktopAgentCatalog {
    pub fn new(
        config_service: Arc<ConfigService>,
        workspace_service: Arc<WorkspaceService>,
    ) -> Self {
        let catalog = Self {
            config_service,
            workspace_service,
            user_custom: RwLock::new(HashMap::new()),
            project_custom: RwLock::new(HashMap::new()),
        };
        catalog.reload_user_custom_agents();
        catalog
    }

    pub fn is_external_subagent_route(&self, _agent_id: &str, _workspace_id: Option<&str>) -> bool {
        false
    }

    pub fn clear_custom_subagents(&self) {
        if let Ok(mut guard) = self.project_custom.write() {
            guard.clear();
        }
    }

    fn reload_user_custom_agents(&self) {
        let roots = CustomAgentDiscoveryRoots {
            workspace_root: None,
            openbitfun_user_agents_dir: Some(self.workspace_service.path_manager().user_agents_dir()),
            home_dir: dirs::home_dir(),
        };
        let report = load_custom_agent_definitions(&roots);
        if let Ok(mut guard) = self.user_custom.write() {
            guard.clear();
            for LoadedCustomAgentDefinition {
                path, definition, ..
            } in report.definitions
            {
                if definition.level == CustomAgentLevel::User {
                    guard.insert(
                        definition.id.to_lowercase(),
                        CustomEntry { path, definition },
                    );
                }
            }
        }
    }

    async fn resolve_workspace_root(&self, workspace_id: &str) -> Option<PathBuf> {
        self.workspace_service
            .require_workspace(workspace_id)
            .await
            .ok()
            .map(|record| record.root_path)
    }

    pub async fn load_custom_agents(&self, workspace_id: Option<&str>) {
        self.reload_user_custom_agents();
        if let Some(workspace_id) = workspace_id {
            self.load_custom_subagents(workspace_id).await;
        }
    }

    pub async fn load_custom_subagents(&self, workspace_id: &str) {
        let Some(root) = self.resolve_workspace_root(workspace_id).await else {
            return;
        };
        let roots = CustomAgentDiscoveryRoots {
            workspace_root: Some(root),
            openbitfun_user_agents_dir: None,
            home_dir: None,
        };
        let report = load_custom_agent_definitions(&roots);
        let mut map = HashMap::new();
        for LoadedCustomAgentDefinition {
            path, definition, ..
        } in report.definitions
        {
            if definition.level == CustomAgentLevel::Project
                && definition.kind == CustomAgentKind::Subagent
            {
                map.insert(
                    definition.id.to_lowercase(),
                    CustomEntry { path, definition },
                );
            }
        }
        if let Ok(mut guard) = self.project_custom.write() {
            guard.insert(workspace_id.to_string(), map);
        }
    }

    fn builtin_mode_infos(&self) -> Vec<AgentInfo> {
        let registry = HarnessRegistry::with_standard_options(StandardPresetOptions::default());
        let all_tools = flint_harness::builtin_tool_names();
        let readonly_tools = flint_harness::readonly_builtin_tool_names();

        // Preserve canonical "Standard" mode first so existing FlowChat UI selectors
        // and config profiles keep exact compatibility, followed by Flint's native presets.
        let mut modes = Vec::new();
        for preset in registry.list() {
            let (id, name) = if preset.id == "standard" {
                ("Standard".to_string(), "Standard".to_string())
            } else {
                (preset.id.clone(), preset.name.clone())
            };
            let tools = if preset.readonly {
                readonly_tools.clone()
            } else {
                all_tools.clone()
            };
            let profile_id = resolve_mode_config_profile_id(&id).into_owned();
            let profile_label = mode_config_profile_label(&profile_id).map(str::to_string);
            let member_ids: Vec<String> = mode_config_profile_member_mode_ids(&profile_id)
                .iter()
                .map(|s| (*s).to_string())
                .collect();
            modes.push(AgentInfo {
                key: format!("mode::builtin::{id}"),
                id: id.clone(),
                name,
                description: preset.description,
                is_readonly: preset.readonly,
                is_review: false,
                tool_count: tools.len(),
                default_tools: tools,
                prompt_cache_scope_key: format!("flint-kernel:{id}"),
                config_profile_id: Some(profile_id),
                config_profile_label: profile_label,
                config_profile_member_mode_ids: member_ids,
                default_enabled: true,
                effective_enabled: true,
                override_state: None,
                state_reason: None,
                source: AgentSource::Builtin,
                subagent_source: None,
                path: None,
                model: None,
                model_is_explicit: None,
                visibility: None,
                external_provider_label: None,
                supports_follow_up: true,
            });
        }
        modes.sort_by_key(|m| (mode_presentation_rank(&m.id), m.id.clone()));
        modes
    }

    pub async fn get_modes_info(&self) -> Vec<AgentInfo> {
        self.get_modes_info_for_workspace(None, true).await
    }

    pub async fn get_modes_info_for_workspace(
        &self,
        _workspace_id: Option<&str>,
        _external_sources_supported: bool,
    ) -> Vec<AgentInfo> {
        self.reload_user_custom_agents();
        let mut modes = self.builtin_mode_infos();
        let existing_ids: HashSet<String> = modes.iter().map(|m| m.id.to_lowercase()).collect();

        if let Ok(guard) = self.user_custom.read() {
            let mut custom_modes: Vec<&CustomEntry> = guard
                .values()
                .filter(|entry| {
                    entry.definition.kind == CustomAgentKind::Mode
                        && !existing_ids.contains(&entry.definition.id.to_lowercase())
                })
                .collect();
            custom_modes.sort_by(|a, b| a.definition.id.cmp(&b.definition.id));
            for entry in custom_modes {
                let def = &entry.definition;
                let profile_id = resolve_mode_config_profile_id(&def.id).into_owned();
                modes.push(AgentInfo {
                    key: format!("mode::user::{}", def.id),
                    id: def.id.clone(),
                    name: def.name.clone(),
                    description: def.description.clone(),
                    is_readonly: def.readonly,
                    is_review: false,
                    tool_count: def.tools.len(),
                    default_tools: def.tools.clone(),
                    prompt_cache_scope_key: format!("flint-kernel:custom:{}", def.id),
                    config_profile_id: Some(profile_id),
                    config_profile_label: None,
                    config_profile_member_mode_ids: Vec::new(),
                    default_enabled: true,
                    effective_enabled: true,
                    override_state: None,
                    state_reason: None,
                    source: AgentSource::User,
                    subagent_source: None,
                    path: Some(entry.path.to_string_lossy().into_owned()),
                    model: Some(def.model.clone()),
                    model_is_explicit: Some(def.model_is_explicit),
                    visibility: None,
                    external_provider_label: None,
                    supports_follow_up: true,
                });
            }
        }
        modes
    }

    async fn user_subagent_overrides(&self) -> AgentSubagentOverrideConfig {
        let Ok(config) = self.config_service.get_config::<GlobalConfig>(None).await else {
            return HashMap::new();
        };
        let mut out: AgentSubagentOverrideConfig = HashMap::new();
        for (profile_id, profile) in config.ai.agent_profiles {
            if !profile.subagent_overrides.is_empty() {
                out.insert(profile_id, profile.subagent_overrides);
            }
        }
        out
    }

    async fn project_subagent_overrides(
        &self,
        workspace_id: Option<&str>,
    ) -> Option<AgentSubagentOverrideConfig> {
        let workspace_id = workspace_id?;
        let root = self.resolve_workspace_root(workspace_id).await?;
        let doc = load_project_agent_profiles_document_local(&root).await.ok()?;
        let mut out = HashMap::new();
        for (profile_id, entry) in doc {
            if !entry.subagents.overrides.is_empty() {
                out.insert(profile_id, entry.subagents.overrides);
            }
        }
        Some(out)
    }

    fn subagent_key(source: SubAgentSource, id: &str) -> String {
        match source {
            SubAgentSource::Builtin => format!("builtin::builtin::{id}"),
            SubAgentSource::Project => format!("project::openbitfun::{id}"),
            SubAgentSource::User => format!("user::openbitfun::{id}"),
            SubAgentSource::External => format!("external::external::{id}"),
        }
    }

    fn to_runtime_override_state(state: AgentSubagentOverrideState) -> SubagentOverrideState {
        match state {
            AgentSubagentOverrideState::Enabled => SubagentOverrideState::Enabled,
            AgentSubagentOverrideState::Disabled => SubagentOverrideState::Disabled,
        }
    }

    fn resolve_override_layers(
        source: SubAgentSource,
        subagent_key: &str,
        parent_agent_type: Option<&str>,
        project_overrides: Option<&AgentSubagentOverrideConfig>,
        user_overrides: &AgentSubagentOverrideConfig,
    ) -> SubagentOverrideLayers {
        let parent_key = parent_agent_type
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(|v| resolve_mode_config_profile_id(v).into_owned());
        let lookup = |map: &AgentSubagentOverrideConfig| -> Option<SubagentOverrideState> {
            let parent = parent_key.as_deref()?;
            map.get(parent)
                .and_then(|p| p.get(subagent_key).copied())
                .map(Self::to_runtime_override_state)
        };
        match source {
            SubAgentSource::Project => SubagentOverrideLayers {
                project_override: project_overrides.and_then(lookup),
                user_override: None,
            },
            SubAgentSource::Builtin | SubAgentSource::User => SubagentOverrideLayers {
                project_override: None,
                user_override: lookup(user_overrides),
            },
            SubAgentSource::External => SubagentOverrideLayers::default(),
        }
    }

    pub async fn get_subagents_info(&self, workspace_id: Option<&str>) -> Vec<AgentInfo> {
        self.get_subagents_for_query(&SubagentQueryContext {
            parent_agent_type: None,
            workspace_id,
            list_scope: SubagentListScope::RegistryManagement,
            include_disabled: true,
            external_sources_supported: true,
        })
        .await
    }

    pub async fn get_subagents_for_query(&self, query: &SubagentQueryContext<'_>) -> Vec<AgentInfo> {
        self.load_custom_agents(query.workspace_id).await;
        let user_overrides = self.user_subagent_overrides().await;
        let project_overrides = self.project_subagent_overrides(query.workspace_id).await;

        let mut list = Vec::new();
        let mut seen_ids = HashSet::new();
        let all_tools = flint_harness::builtin_tool_names();
        let readonly_tools = flint_harness::readonly_builtin_tool_names();

        // 1. Built-in subagents from flint-harness
        for spec in builtin_subagent_specs() {
            seen_ids.insert(spec.id.to_lowercase());
            let source = SubAgentSource::Builtin;
            let key = Self::subagent_key(source, &spec.id);
            let policy = SubagentVisibilityPolicy::public();
            let default_enabled = resolve_subagent_default_enabled(
                subagent_source_kind(Some(source)),
                &policy,
                query.parent_agent_type,
            );
            let layers = Self::resolve_override_layers(
                source,
                &key,
                query.parent_agent_type,
                project_overrides.as_ref(),
                &user_overrides,
            );
            let availability = resolve_subagent_availability(
                subagent_source_kind(Some(source)),
                default_enabled,
                layers,
            );
            if !query.include_disabled && !availability.effective_enabled {
                continue;
            }
            let tools = if spec.readonly {
                readonly_tools.clone()
            } else {
                all_tools.clone()
            };
            list.push(AgentInfo {
                key,
                id: spec.id.clone(),
                name: spec.name,
                description: spec.description,
                is_readonly: spec.readonly,
                is_review: spec.id.starts_with("Review"),
                tool_count: tools.len(),
                default_tools: tools,
                prompt_cache_scope_key: format!("flint-kernel:subagent:{}", spec.id),
                config_profile_id: None,
                config_profile_label: None,
                config_profile_member_mode_ids: Vec::new(),
                default_enabled,
                effective_enabled: availability.effective_enabled,
                override_state: availability.override_state,
                state_reason: availability.state_reason,
                source: AgentSource::Builtin,
                subagent_source: Some(source),
                path: None,
                model: spec.preferred_model,
                model_is_explicit: None,
                visibility: Some(policy.summary()),
                external_provider_label: None,
                supports_follow_up: true,
            });
        }

        // 2. Project custom subagents (highest precedence for custom)
        if let Some(workspace_id) = query.workspace_id {
            if let Ok(guard) = self.project_custom.read() {
                if let Some(project_map) = guard.get(workspace_id) {
                    let mut entries: Vec<&CustomEntry> = project_map.values().collect();
                    entries.sort_by(|a, b| a.definition.id.cmp(&b.definition.id));
                    for entry in entries {
                        let def = &entry.definition;
                        if !seen_ids.insert(def.id.to_lowercase()) {
                            continue;
                        }
                        list.push(self.custom_subagent_info(
                            entry,
                            SubAgentSource::Project,
                            query.parent_agent_type,
                            project_overrides.as_ref(),
                            &user_overrides,
                        ));
                    }
                }
            }
        }

        // 3. User custom subagents
        if let Ok(guard) = self.user_custom.read() {
            let mut entries: Vec<&CustomEntry> = guard
                .values()
                .filter(|e| e.definition.kind == CustomAgentKind::Subagent)
                .collect();
            entries.sort_by(|a, b| a.definition.id.cmp(&b.definition.id));
            for entry in entries {
                let def = &entry.definition;
                if !seen_ids.insert(def.id.to_lowercase()) {
                    continue;
                }
                list.push(self.custom_subagent_info(
                    entry,
                    SubAgentSource::User,
                    query.parent_agent_type,
                    project_overrides.as_ref(),
                    &user_overrides,
                ));
            }
        }

        if !query.include_disabled {
            list.retain(|item| item.effective_enabled);
        }
        list
    }

    fn custom_subagent_info(
        &self,
        entry: &CustomEntry,
        source: SubAgentSource,
        parent_agent_type: Option<&str>,
        project_overrides: Option<&AgentSubagentOverrideConfig>,
        user_overrides: &AgentSubagentOverrideConfig,
    ) -> AgentInfo {
        let def = &entry.definition;
        let key = Self::subagent_key(source, &def.id);
        let policy = SubagentVisibilityPolicy::public();
        let default_enabled = resolve_subagent_default_enabled(
            subagent_source_kind(Some(source)),
            &policy,
            parent_agent_type,
        );
        let layers = Self::resolve_override_layers(
            source,
            &key,
            parent_agent_type,
            project_overrides,
            user_overrides,
        );
        let availability = resolve_subagent_availability(
            subagent_source_kind(Some(source)),
            default_enabled,
            layers,
        );
        AgentInfo {
            key,
            id: def.id.clone(),
            name: def.name.clone(),
            description: def.description.clone(),
            is_readonly: def.readonly,
            is_review: def.review,
            tool_count: def.tools.len(),
            default_tools: def.tools.clone(),
            prompt_cache_scope_key: format!("flint-kernel:custom-subagent:{}", def.id),
            config_profile_id: None,
            config_profile_label: None,
            config_profile_member_mode_ids: Vec::new(),
            default_enabled,
            effective_enabled: availability.effective_enabled,
            override_state: availability.override_state,
            state_reason: availability.state_reason,
            source: match source {
                SubAgentSource::Project => AgentSource::Project,
                SubAgentSource::User => AgentSource::User,
                SubAgentSource::Builtin => AgentSource::Builtin,
                SubAgentSource::External => AgentSource::External,
            },
            subagent_source: Some(source),
            path: Some(entry.path.to_string_lossy().into_owned()),
            model: Some(def.model.clone()),
            model_is_explicit: Some(def.model_is_explicit),
            visibility: Some(policy.summary()),
            external_provider_label: None,
            supports_follow_up: true,
        }
    }

    pub async fn mode_manageable_subagent_counts(
        &self,
        modes: &[AgentInfo],
        workspace_id: Option<&str>,
        external_sources_supported: bool,
    ) -> HashMap<String, usize> {
        let mut counts = HashMap::new();
        for mode in modes {
            let profile_id = mode
                .config_profile_id
                .clone()
                .unwrap_or_else(|| mode.id.clone());
            if counts.contains_key(&profile_id) {
                continue;
            }
            let list = self
                .get_subagents_for_query(&SubagentQueryContext {
                    parent_agent_type: Some(&mode.id),
                    workspace_id,
                    list_scope: SubagentListScope::RegistryManagement,
                    include_disabled: true,
                    external_sources_supported,
                })
                .await;
            counts.insert(profile_id, list.len());
        }
        counts
    }

    fn find_custom_entry(&self, agent_id: &str, workspace_id: Option<&str>) -> Option<CustomEntry> {
        let needle = agent_id.trim().to_lowercase();
        if let Some(ws) = workspace_id {
            if let Ok(guard) = self.project_custom.read() {
                if let Some(entry) = guard.get(ws).and_then(|map| map.get(&needle)) {
                    return Some(entry.clone());
                }
            }
        }
        if let Ok(guard) = self.user_custom.read() {
            if let Some(entry) = guard.get(&needle) {
                return Some(entry.clone());
            }
        }
        None
    }

    fn custom_entry_to_detail(entry: &CustomEntry) -> CustomAgentDetail {
        let def = &entry.definition;
        CustomAgentDetail {
            agent_id: def.id.clone(),
            kind: match def.kind {
                CustomAgentKind::Mode => "mode".to_string(),
                CustomAgentKind::Subagent => "subagent".to_string(),
            },
            name: def.name.clone(),
            description: def.description.clone(),
            prompt: def.prompt.clone(),
            tools: def.tools.clone(),
            readonly: def.readonly,
            review: def.review,
            model: def.model.clone(),
            path: entry.path.to_string_lossy().into_owned(),
            user_context_policy: def
                .user_context_policy
                .sections
                .iter()
                .map(|section| match section {
                    openbitfun_agent_runtime::prompt::UserContextSection::WorkspaceContext => {
                        "workspace_context"
                    }
                    openbitfun_agent_runtime::prompt::UserContextSection::WorkspaceInstructions => {
                        "workspace_instructions"
                    }
                    openbitfun_agent_runtime::prompt::UserContextSection::ProjectLayout => {
                        "project_layout"
                    }
                    openbitfun_agent_runtime::prompt::UserContextSection::MemorySummary => {
                        "memory_summary"
                    }
                })
                .map(str::to_string)
                .collect(),
            level: match def.level {
                CustomAgentLevel::User => "user".to_string(),
                CustomAgentLevel::Project => "project".to_string(),
            },
        }
    }

    pub async fn get_custom_agent_detail(
        &self,
        agent_id: &str,
        workspace_id: Option<&str>,
    ) -> Result<CustomAgentDetail, String> {
        self.load_custom_agents(workspace_id).await;
        let entry = self
            .find_custom_entry(agent_id, workspace_id)
            .ok_or_else(|| format!("Custom agent '{}' not found", agent_id))?;
        Ok(Self::custom_entry_to_detail(&entry))
    }

    pub async fn get_custom_subagent_detail(
        &self,
        subagent_id: &str,
        workspace_id: Option<&str>,
    ) -> Result<CustomSubagentDetail, String> {
        self.load_custom_agents(workspace_id).await;
        let entry = self
            .find_custom_entry(subagent_id, workspace_id)
            .filter(|e| e.definition.kind == CustomAgentKind::Subagent)
            .ok_or_else(|| format!("Custom subagent '{}' not found", subagent_id))?;
        Ok(Self::custom_entry_to_detail(&entry))
    }

    pub fn save_new_custom_agent(
        &self,
        path: &Path,
        definition: &CustomAgentDefinition,
    ) -> Result<(), String> {
        custom_agent_save_markdown_file(path, definition)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn update_custom_agent_definition(
        &self,
        agent_id: &str,
        workspace_id: Option<&str>,
        name: String,
        description: String,
        prompt: String,
        tools: Option<Vec<String>>,
        readonly: Option<bool>,
        review: Option<bool>,
        user_context_policy: Option<UserContextPolicy>,
        model: Option<String>,
    ) -> Result<(), String> {
        self.load_custom_agents(workspace_id).await;
        let mut entry = self
            .find_custom_entry(agent_id, workspace_id)
            .ok_or_else(|| format!("Custom agent '{}' not found", agent_id))?;

        entry.definition.name = name;
        entry.definition.description = description;
        entry.definition.prompt = prompt;
        if let Some(tools) = tools.filter(|t| !t.is_empty()) {
            entry.definition.tools = tools;
        }
        if let Some(review) = review {
            entry.definition.review = review;
            if review {
                entry.definition.readonly = true;
            }
        }
        if let Some(readonly) = readonly {
            if !entry.definition.review {
                entry.definition.readonly = readonly;
            }
        }
        if let Some(policy) = user_context_policy {
            entry.definition.user_context_policy = policy;
        }
        if let Some(model) = model {
            let trimmed = model.trim();
            if trimmed.is_empty() {
                entry.definition.model =
                    custom_agent_model_or_default(entry.definition.kind, None).to_string();
                entry.definition.model_is_explicit = false;
            } else {
                entry.definition.model = trimmed.to_string();
                entry.definition.model_is_explicit = true;
            }
        }

        custom_agent_save_markdown_file(&entry.path, &entry.definition)?;
        self.load_custom_agents(workspace_id).await;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn update_custom_subagent_definition(
        &self,
        subagent_id: &str,
        workspace_id: Option<&str>,
        description: String,
        prompt: String,
        tools: Option<Vec<String>>,
        readonly: Option<bool>,
        review: Option<bool>,
    ) -> Result<(), String> {
        let current = self
            .get_custom_subagent_detail(subagent_id, workspace_id)
            .await?;
        self.update_custom_agent_definition(
            subagent_id,
            workspace_id,
            current.name,
            description,
            prompt,
            tools,
            readonly,
            review,
            None,
            None,
        )
        .await
    }

    pub fn remove_custom_agent(&self, agent_id: &str) -> Result<Option<String>, String> {
        let needle = agent_id.trim().to_lowercase();
        if let Ok(mut guard) = self.project_custom.write() {
            for map in guard.values_mut() {
                if let Some(entry) = map.remove(&needle) {
                    return Ok(Some(entry.path.to_string_lossy().into_owned()));
                }
            }
        }
        if let Ok(mut guard) = self.user_custom.write() {
            if let Some(entry) = guard.remove(&needle) {
                return Ok(Some(entry.path.to_string_lossy().into_owned()));
            }
        }
        Ok(None)
    }

    pub fn remove_subagent(&self, subagent_id: &str) -> Result<Option<String>, String> {
        self.remove_custom_agent(subagent_id)
    }

    pub fn get_custom_subagent_config(
        &self,
        subagent_id: &str,
        workspace_id: Option<&str>,
    ) -> Option<CustomSubagentConfig> {
        let entry = self
            .find_custom_entry(subagent_id, workspace_id)
            .filter(|e| e.definition.kind == CustomAgentKind::Subagent)?;
        Some(CustomSubagentConfig {
            model: entry.definition.model,
            model_is_explicit: entry.definition.model_is_explicit,
        })
    }

    pub fn has_project_custom_subagent(&self, subagent_id: &str) -> bool {
        let needle = subagent_id.trim().to_lowercase();
        self.project_custom
            .read()
            .map(|guard| guard.values().any(|map| map.contains_key(&needle)))
            .unwrap_or(false)
    }

    pub fn update_and_save_custom_subagent_config(
        &self,
        subagent_id: &str,
        model: Option<String>,
        clear_model_override: bool,
        workspace_id: Option<&str>,
    ) -> Result<(), String> {
        let mut entry = self
            .find_custom_entry(subagent_id, workspace_id)
            .filter(|e| e.definition.kind == CustomAgentKind::Subagent)
            .ok_or_else(|| format!("Custom subagent '{}' not found", subagent_id))?;

        if clear_model_override {
            entry.definition.model =
                custom_agent_model_or_default(CustomAgentKind::Subagent, None).to_string();
            entry.definition.model_is_explicit = false;
        } else if let Some(model) = model {
            let trimmed = model.trim();
            if trimmed.is_empty() {
                entry.definition.model =
                    custom_agent_model_or_default(CustomAgentKind::Subagent, None).to_string();
                entry.definition.model_is_explicit = false;
            } else {
                entry.definition.model = trimmed.to_string();
                entry.definition.model_is_explicit = true;
            }
        }

        custom_agent_save_markdown_file(&entry.path, &entry.definition)?;

        let needle = subagent_id.trim().to_lowercase();
        match entry.definition.level {
            CustomAgentLevel::Project => {
                if let Some(ws) = workspace_id {
                    if let Ok(mut guard) = self.project_custom.write() {
                        guard.entry(ws.to_string()).or_default().insert(needle, entry);
                    }
                }
            }
            CustomAgentLevel::User => {
                if let Ok(mut guard) = self.user_custom.write() {
                    guard.insert(needle, entry);
                }
            }
        }
        Ok(())
    }

    pub async fn update_subagent_override(
        &self,
        parent_agent_type: &str,
        agent_id: &str,
        enabled: bool,
        workspace_id: Option<&str>,
    ) -> Result<(), String> {
        let parent_agent_type = parent_agent_type.trim();
        if parent_agent_type.is_empty() {
            return Err("parent_agent_type is required to update subagent availability".to_string());
        }

        self.load_custom_agents(workspace_id).await;
        let (source, canonical_id) = if let Some(entry) = self
            .find_custom_entry(agent_id, workspace_id)
            .filter(|e| e.definition.kind == CustomAgentKind::Subagent)
        {
            let source = match entry.definition.level {
                CustomAgentLevel::Project => SubAgentSource::Project,
                CustomAgentLevel::User => SubAgentSource::User,
            };
            (source, entry.definition.id)
        } else if let Some(spec) = builtin_subagent_specs()
            .into_iter()
            .find(|s| s.id.eq_ignore_ascii_case(agent_id))
        {
            (SubAgentSource::Builtin, spec.id)
        } else {
            return Err(format!("Subagent not found: {agent_id}"));
        };

        let subagent_key = Self::subagent_key(source, &canonical_id);
        let policy = SubagentVisibilityPolicy::public();
        let default_enabled = resolve_subagent_default_enabled(
            subagent_source_kind(Some(source)),
            &policy,
            Some(parent_agent_type),
        );
        let state = if enabled {
            AgentSubagentOverrideState::Enabled
        } else {
            AgentSubagentOverrideState::Disabled
        };
        let profile_id = resolve_mode_config_profile_id(parent_agent_type).into_owned();

        match source {
            SubAgentSource::Project => {
                let ws_id = workspace_id.ok_or_else(|| {
                    format!(
                        "workspace_id is required to update project subagent availability for '{}'",
                        agent_id
                    )
                })?;
                let root = self
                    .resolve_workspace_root(ws_id)
                    .await
                    .ok_or_else(|| format!("Workspace '{}' not found", ws_id))?;
                let mut doc = load_project_agent_profiles_document_local(&root)
                    .await
                    .map_err(|e| e.to_string())?;
                let next_state = (enabled != default_enabled).then_some(state);
                set_project_subagent_override_state(&mut doc, &profile_id, &subagent_key, next_state);
                save_project_agent_profiles_document_local(&root, &doc)
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(())
            }
            SubAgentSource::Builtin | SubAgentSource::User => {
                self.config_service
                    .update_config("", |config: &mut GlobalConfig| {
                        let profile = config
                            .ai
                            .agent_profiles
                            .entry(profile_id.clone())
                            .or_default();
                        let overrides: &mut ParentSubagentOverrideConfig =
                            &mut profile.subagent_overrides;
                        if enabled == default_enabled {
                            overrides.remove(&subagent_key);
                        } else {
                            overrides.insert(subagent_key.clone(), state);
                        }
                        Ok(())
                    })
                    .await
                    .map_err(|e| e.to_string())
            }
            SubAgentSource::External => Err(format!(
                "External subagent '{}' is read-only; manage it in External AI Apps",
                agent_id
            )),
        }
    }
}

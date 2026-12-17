//! Declarative `HarnessPreset` abstraction and `HarnessRegistry` for reversible mode hot-swapping.
//!
//! Changing modes (`standard`, `freehand`, `code`, `verify`, `research`, `creator`, or custom
//! presets in `.flint/presets/*.json`) NEVER swaps the physical engine; it unmounts the previous
//! preset's `ScopeId` and mounts the target preset's tools, extensions, and prompt fragments
//! cleanly onto the same `KernelSession`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use flint_kernel::{KernelExtension, KernelSession, KernelTool, ScopeId};

/// Public metadata describing one registered Harness Preset (for UI pickers & Creator mode).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessPresetInfo {
    pub id: String,
    pub name: String,
    pub description: String,
    pub readonly: bool,
    pub editable_transcript_projection: bool,
}

/// A composable Harness recipe assembled on top of `flint-kernel`.
#[async_trait]
pub trait HarnessPreset: Send + Sync {
    fn info(&self) -> HarnessPresetInfo;

    /// Base system prompt rendered for this preset (kept immutable across turns for prompt caching).
    fn base_system_prompt(&self, session: &KernelSession) -> String;

    /// Core tools registered into the preset's reversible `ScopeId`.
    fn build_tools(&self, session: &KernelSession) -> Vec<Arc<dyn KernelTool>>;

    /// Lifecycle extensions mounted into the preset's reversible `ScopeId`.
    fn build_extensions(&self, session: &KernelSession) -> Vec<Arc<dyn KernelExtension>> {
        let _ = session;
        Vec::new()
    }
}

/// Registry holding built-in and user-authored `HarnessPreset`s and applying them to sessions.
#[derive(Default)]
pub struct HarnessRegistry {
    presets: HashMap<String, Arc<dyn HarnessPreset>>,
    order: Vec<String>,
    standard_options: crate::presets::StandardPresetOptions,
}

impl HarnessRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Build a registry pre-populated with all canonical built-in Flint presets.
    pub fn with_builtins() -> Self {
        Self::with_standard_options(crate::presets::StandardPresetOptions::default())
    }

    /// Build a registry whose built-in presets receive host-injected model catalog, Spark
    /// manager, and MCP invoker handles.
    pub fn with_standard_options(options: crate::presets::StandardPresetOptions) -> Self {
        let mut reg = Self {
            presets: HashMap::new(),
            order: Vec::new(),
            standard_options: options.clone(),
        };
        reg.register(Arc::new(crate::presets::StandardPreset::with_options(
            options.clone(),
        )));
        reg.register(Arc::new(crate::presets::PlanPreset::with_options(
            options.clone(),
        )));
        reg.register(Arc::new(crate::presets::VerifyPreset::with_options(
            options.clone(),
        )));
        reg.register(Arc::new(crate::presets::DebugPreset::with_options(
            options.clone(),
        )));
        reg.register(Arc::new(crate::presets::SwarmPreset::with_options(
            options.clone(),
        )));
        reg.register(Arc::new(crate::presets::AutopilotPreset::with_options(
            options.clone(),
        )));
        reg.register(Arc::new(crate::presets::CodePreset::with_options(
            options.clone(),
        )));
        reg.register(Arc::new(crate::presets::FreehandPreset::new()));
        reg.register(Arc::new(crate::presets::ResearchPreset::with_options(
            options.clone(),
        )));
        reg.register(Arc::new(crate::presets::ReviewPreset::with_options(
            options.clone(),
        )));
        reg.register(Arc::new(crate::presets::CreatorPreset::with_options(
            options,
        )));
        reg
    }

    pub fn register(&mut self, preset: Arc<dyn HarnessPreset>) {
        let id = preset.info().id;
        if !self.presets.contains_key(&id) {
            self.order.push(id.clone());
        }
        self.presets.insert(id, preset);
    }

    pub fn get(&self, id: &str) -> Option<Arc<dyn HarnessPreset>> {
        self.presets.get(id).map(Arc::clone)
    }

    /// Resolve a built-in preset or a workspace/user-global custom preset from `.flint/presets/*.json`.
    pub fn resolve_for_workspace(
        &self,
        id: &str,
        workspace_dir: &Path,
    ) -> Option<Arc<dyn HarnessPreset>> {
        if let Some(builtin) = self.get(id) {
            return Some(builtin);
        }
        let target = id.trim().to_ascii_lowercase();
        crate::presets::discover_custom_presets(workspace_dir)
            .into_iter()
            .find(|spec| spec.id == target)
            .map(|spec| {
                Arc::new(crate::presets::CustomPreset::new(
                    spec,
                    self.standard_options.clone(),
                )) as Arc<dyn HarnessPreset>
            })
    }

    pub fn list(&self) -> Vec<HarnessPresetInfo> {
        self.order
            .iter()
            .filter_map(|id| self.presets.get(id).map(|p| p.info()))
            .collect()
    }

    /// List all built-in presets followed by any custom presets discovered in `workspace_dir`.
    pub fn list_for_workspace(&self, workspace_dir: Option<&Path>) -> Vec<HarnessPresetInfo> {
        let mut items = self.list();
        if let Some(ws) = workspace_dir {
            for spec in crate::presets::discover_custom_presets(ws) {
                if !items.iter().any(|p| p.id == spec.id) {
                    let custom =
                        crate::presets::CustomPreset::new(spec, self.standard_options.clone());
                    items.push(custom.info());
                }
            }
        }
        items
    }

    /// Mount (or hot-swap) `preset_id` onto `session` inside a fresh reversible `ScopeId`.
    /// Any tools, hooks, and prompt fragments from the previously active preset are cleanly unwound.
    pub async fn apply_to_session(
        &self,
        session: &mut KernelSession,
        preset_id: &str,
    ) -> Result<ScopeId, String> {
        let workdir = session.config().workdir.clone();
        let preset = self
            .resolve_for_workspace(preset_id, &workdir)
            .ok_or_else(|| format!("unknown harness preset: {preset_id}"))?;
        Self::apply_preset_instance(session, preset.as_ref()).await
    }

    /// Mount an explicit host-constructed `HarnessPreset` instance (such as `CollabReadOnlyPreset`
    /// carrying a validated `RoomExecutionContext`) onto `session` inside a fresh reversible `ScopeId`.
    pub async fn apply_preset_instance(
        session: &mut KernelSession,
        preset: &dyn HarnessPreset,
    ) -> Result<ScopeId, String> {
        let new_scope = ScopeId::new();
        let prompt = preset.base_system_prompt(session);
        let tools_to_register = preset.build_tools(session);
        let extensions_to_mount = preset.build_extensions(session);

        // Register tools first, then mount extensions; roll back on mount failure.
        for tool in tools_to_register {
            session.tools().register(new_scope, tool);
        }

        let cfg = session.config().clone();
        let ports = session.ports().clone();
        let sid = session.session_id().to_string();
        let sdir = session.session_dir().to_path_buf();
        let tools_reg = session.tools().clone();
        let ext_runtime = session.extensions().clone();

        for ext in extensions_to_mount {
            if let Err(err) = ext_runtime
                .mount(new_scope, ext, &tools_reg, &sid, &sdir, &cfg, &ports)
                .await
            {
                let _ = ext_runtime.unmount_scope(new_scope, &tools_reg).await;
                return Err(err);
            }
        }

        // Toggle compaction default according to preset policy (`freehand` disables auto-compaction
        // on local workspaces to preserve its editable transcript projection; remote SSH workspaces
        // keep kernel auto-compaction on since remote bash cannot edit host-local transcript.json).
        let info = preset.info();
        let use_editable_transcript =
            info.editable_transcript_projection && !session.ports().workspace.is_remote();
        session.set_preset_auto_compaction(!use_editable_transcript);

        session.set_base_system_prompt(prompt);
        if let Some(prev_scope) = session.set_active_preset_scope(info.id, new_scope) {
            let _ = ext_runtime.unmount_scope(prev_scope, &tools_reg).await;
        }
        Ok(new_scope)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::extensions::CONFIGURE_VERIFY_CHECKS_TOOL;
    use crate::presets::{save_custom_preset, CustomPresetSpec, SAVE_CUSTOM_PRESET_TOOL};
    use crate::tools::RUN_CODE_TOOL_NAME;
    use flint_kernel::{invoke_registered_tool, HostPorts, KernelConfig};
    use serde_json::json;
    use tokio_util::sync::CancellationToken;

    #[tokio::test]
    async fn registry_mounts_and_hot_swaps_all_builtin_presets_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.path().to_path_buf();
        let ports = HostPorts::local_default(dir.path());
        let mut session =
            KernelSession::open(dir.path().join("s"), "none", "", cfg, ports).unwrap();

        let reg = HarnessRegistry::with_builtins();
        let ids: Vec<String> = reg.list().into_iter().map(|p| p.id).collect();
        assert_eq!(
            ids,
            vec![
                "standard",
                "plan",
                "verify",
                "debug",
                "swarm",
                "autopilot",
                "code",
                "freehand",
                "research",
                "review",
                "creator"
            ]
        );

        // 1. Standard
        reg.apply_to_session(&mut session, "standard").await.unwrap();
        assert_eq!(session.preset_id(), "standard");
        assert!(session.tools().get("Edit").is_some());
        assert!(session.tools().get(RUN_CODE_TOOL_NAME).is_none());

        // 1b. Plan: read-only on source code, mounts SavePlan/ListPlans and AskUserQuestion
        reg.apply_to_session(&mut session, "plan").await.unwrap();
        assert_eq!(session.preset_id(), "plan");
        assert!(session.tools().get("Read").is_some());
        assert!(session.tools().get("AskUserQuestion").is_some());
        assert!(session.tools().get(crate::presets::SAVE_PLAN_TOOL).is_some());
        assert!(session.tools().get("Edit").is_none());
        assert!(session.tools().get("ExecCommand").is_none());

        // 2. Code (PTC): RunCode is Eager; Edit is Deferred
        reg.apply_to_session(&mut session, "code").await.unwrap();
        assert_eq!(session.preset_id(), "code");
        assert!(session.tools().get(RUN_CODE_TOOL_NAME).is_some());
        let code_wire: Vec<String> = session
            .tools()
            .wire_tool_specs()
            .into_iter()
            .filter_map(|v| v.get("name").and_then(|n| n.as_str()).map(ToString::to_string))
            .collect();
        assert!(code_wire.contains(&RUN_CODE_TOOL_NAME.to_string()));
        assert!(!code_wire.contains(&"Edit".to_string()));
        assert!(session.tools().get("Edit").is_some());

        // 3. Verify: mounts ConfigureVerifyChecks, unwinds RunCode
        reg.apply_to_session(&mut session, "verify").await.unwrap();
        assert_eq!(session.preset_id(), "verify");
        assert!(session.tools().get(CONFIGURE_VERIFY_CHECKS_TOOL).is_some());
        assert!(session.tools().get(RUN_CODE_TOOL_NAME).is_none());

        // 4. Research: strictly read-only, no Write/Edit/ExecCommand
        reg.apply_to_session(&mut session, "research").await.unwrap();
        assert_eq!(session.preset_id(), "research");
        assert!(session.tools().get("Read").is_some());
        assert!(session.tools().get("Write").is_none());
        assert!(session.tools().get("Edit").is_none());
        assert!(session.tools().get("ExecCommand").is_none());

        // 4b. Review: strictly read-only + GitInspect
        reg.apply_to_session(&mut session, "review").await.unwrap();
        assert_eq!(session.preset_id(), "review");
        assert!(session.tools().get(crate::presets::GIT_INSPECT_TOOL).is_some());
        assert!(session.tools().get("Edit").is_none());

        // 4c. Debug: mounts DebugLedger
        reg.apply_to_session(&mut session, "debug").await.unwrap();
        assert_eq!(session.preset_id(), "debug");
        assert!(session.tools().get(crate::presets::DEBUG_LEDGER_TOOL).is_some());

        // 4d. Swarm: coordinator mode with SwarmRegisterSlices and no direct Edit
        reg.apply_to_session(&mut session, "swarm").await.unwrap();
        assert_eq!(session.preset_id(), "swarm");
        assert!(session.tools().get(crate::presets::SWARM_REGISTER_SLICES_TOOL).is_some());
        assert!(session.tools().get("Edit").is_none());

        // 4e. Autopilot: mounts ConfigureAutopilotGoal + ConfigureVerifyChecks
        reg.apply_to_session(&mut session, "autopilot").await.unwrap();
        assert_eq!(session.preset_id(), "autopilot");
        assert!(session.tools().get(crate::presets::CONFIGURE_AUTOPILOT_GOAL_TOOL).is_some());
        assert!(session.tools().get(CONFIGURE_VERIFY_CHECKS_TOOL).is_some());

        // 5. Creator: mounts SaveCustomPreset
        reg.apply_to_session(&mut session, "creator").await.unwrap();
        assert_eq!(session.preset_id(), "creator");
        assert!(session.tools().get(SAVE_CUSTOM_PRESET_TOOL).is_some());

        // 6. Freehand: unwinds everything down to single `bash` tool & disables compaction
        let s1 = reg.apply_to_session(&mut session, "freehand").await.unwrap();
        assert_eq!(session.preset_id(), "freehand");
        assert!(!session.config().compaction.enabled);
        assert_eq!(session.tools().list_names(), vec!["bash".to_string()]);

        // Re-applying swaps scopes with zero duplicate tools or hooks.
        let s2 = reg.apply_to_session(&mut session, "freehand").await.unwrap();
        assert_ne!(s1, s2);
        assert_eq!(session.tools().list_names(), vec!["bash".to_string()]);
    }

    #[tokio::test]
    async fn custom_preset_discovery_and_readonly_guard_work_end_to_end() {
        let dir = tempfile::tempdir().unwrap();
        save_custom_preset(
            dir.path(),
            CustomPresetSpec {
                id: "rust-auditor".into(),
                name: "Rust Auditor".into(),
                description: "Read-only Rust security reviewer".into(),
                base_preset: "standard".into(),
                readonly: true,
                system_prompt: String::new(),
                append_system_prompt: "Audit unsafe blocks carefully.".into(),
                verify_commands: vec![],
                allowed_tools: vec![],
                blocked_tools: vec!["Delete".into()],
            },
        )
        .unwrap();

        let reg = HarnessRegistry::with_builtins();
        let listed = reg.list_for_workspace(Some(dir.path()));
        assert!(listed.iter().any(|p| p.id == "rust-auditor" && p.readonly));

        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.path().to_path_buf();
        let ports = HostPorts::local_default(dir.path());
        let mut session =
            KernelSession::open(dir.path().join("s"), "none", "", cfg.clone(), ports.clone())
                .unwrap();

        reg.apply_to_session(&mut session, "rust-auditor")
            .await
            .unwrap();
        assert_eq!(session.preset_id(), "rust-auditor");
        assert!(session.tools().get("Delete").is_none());

        // Write is still registered via base=standard, so ReadOnlyGuardExtension MUST block it.
        let out = invoke_registered_tool(
            "Write",
            "Write",
            "c1",
            json!({ "path": "blocked.txt", "content": "x" }),
            session.tools(),
            session.extensions(),
            session.ports(),
            &Arc::new(cfg),
            session.session_id(),
            session.session_dir(),
            "t1",
            CancellationToken::new(),
        )
        .await;
        assert!(out.is_error);
        assert!(out.content_for_llm.contains("disabled in read-only preset"));
        assert!(!dir.path().join("blocked.txt").exists());
    }
}

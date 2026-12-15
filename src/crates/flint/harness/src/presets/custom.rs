//! Custom user-authored Harness Presets discovered from `.flint/presets/*.json`.
//!
//! Allows users (and `CreatorPreset`) to author declarative Harness recipes on disk without
//! recompiling Rust, hot-load them into `HarnessRegistry`, and hot-swap into them mid-session.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use flint_kernel::{KernelExtension, KernelSession, KernelTool, ToolCallDecision};

use crate::extensions::{ReadOnlyGuardExtension, VerifyLoopExtension};
use crate::preset::{HarnessPreset, HarnessPresetInfo};
use crate::presets::{
    AutopilotPreset, CodePreset, DebugPreset, FreehandPreset, PlanPreset, ResearchPreset,
    ReviewPreset, StandardPreset, StandardPresetOptions, SwarmPreset, VerifyPreset,
};

/// Declarative on-disk specification for a user-authored Harness Preset.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomPresetSpec {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_base_preset")]
    pub base_preset: String,
    #[serde(default)]
    pub readonly: bool,
    #[serde(default)]
    pub system_prompt: String,
    #[serde(default)]
    pub append_system_prompt: String,
    #[serde(default)]
    pub verify_commands: Vec<String>,
    #[serde(default)]
    pub allowed_tools: Vec<String>,
    #[serde(default)]
    pub blocked_tools: Vec<String>,
}

fn default_base_preset() -> String {
    "standard".to_string()
}

pub fn validate_preset_id(id: &str) -> Result<String, String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 48 {
        return Err("preset id must be 1..=48 characters".into());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("preset id may only contain ASCII letters, digits, `-`, and `_`".into());
    }
    let reserved = [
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
        "creator",
    ];
    if reserved.iter().any(|r| r.eq_ignore_ascii_case(trimmed)) {
        return Err(format!("preset id `{trimmed}` is reserved for a built-in preset"));
    }
    Ok(trimmed.to_ascii_lowercase())
}

/// Default directories scanned for custom presets (`<workspace>/.flint/presets` and `~/.flint/presets`).
pub fn custom_preset_roots(workspace_dir: &Path) -> Vec<PathBuf> {
    let mut roots = vec![workspace_dir.join(".flint").join("presets")];
    if let Some(home) = dirs::home_dir() {
        let global = home.join(".flint").join("presets");
        if !roots.contains(&global) {
            roots.push(global);
        }
    }
    roots
}

/// Discover all valid custom presets from workspace and user-global `.flint/presets/*.json`.
/// Workspace definitions override user-global ones with the same `id`.
pub fn discover_custom_presets(workspace_dir: &Path) -> Vec<CustomPresetSpec> {
    let mut specs: Vec<CustomPresetSpec> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for root in custom_preset_roots(workspace_dir) {
        let Ok(entries) = std::fs::read_dir(&root) else {
            continue;
        };
        let mut files: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("json"))
            .collect();
        files.sort();

        for path in files {
            let Ok(raw) = std::fs::read_to_string(&path) else {
                continue;
            };
            let Ok(mut spec) = serde_json::from_str::<CustomPresetSpec>(&raw) else {
                continue;
            };
            let Ok(valid_id) = validate_preset_id(&spec.id) else {
                continue;
            };
            spec.id = valid_id.clone();
            if seen.insert(valid_id) {
                specs.push(spec);
            }
        }
    }
    specs
}

/// Persist a validated custom preset into `<workspace>/.flint/presets/<id>.json`.
pub fn save_custom_preset(workspace_dir: &Path, mut spec: CustomPresetSpec) -> Result<PathBuf, String> {
    spec.id = validate_preset_id(&spec.id)?;
    if spec.name.trim().is_empty() {
        spec.name = spec.id.clone();
    }
    let dir = workspace_dir.join(".flint").join("presets");
    std::fs::create_dir_all(&dir).map_err(|e| format!("failed to create {}: {e}", dir.display()))?;
    let path = dir.join(format!("{}.json", spec.id));
    let body = serde_json::to_string_pretty(&spec)
        .map_err(|e| format!("failed to serialize preset: {e}"))?;
    std::fs::write(&path, body).map_err(|e| format!("failed to write {}: {e}", path.display()))?;
    Ok(path)
}

struct CustomToolFilterExtension {
    preset_id: String,
    allowed_tools: Vec<String>,
    blocked_tools: Vec<String>,
}

#[async_trait]
impl KernelExtension for CustomToolFilterExtension {
    fn id(&self) -> &str {
        "flint.custom_tool_filter"
    }

    async fn before_tool_call(
        &self,
        tool_name: &str,
        _call_id: &str,
        _args: &serde_json::Value,
    ) -> ToolCallDecision {
        if self
            .blocked_tools
            .iter()
            .any(|b| b.eq_ignore_ascii_case(tool_name))
        {
            return ToolCallDecision::Deny(format!(
                "tool `{tool_name}` is blocked by custom preset `{}`",
                self.preset_id
            ));
        }
        if !self.allowed_tools.is_empty()
            && !self
                .allowed_tools
                .iter()
                .any(|a| a.eq_ignore_ascii_case(tool_name))
        {
            return ToolCallDecision::Deny(format!(
                "tool `{tool_name}` is not in allowedTools for custom preset `{}`",
                self.preset_id
            ));
        }
        ToolCallDecision::Allow
    }
}

/// Runtime `HarnessPreset` adapter built from a `CustomPresetSpec`.
pub struct CustomPreset {
    spec: CustomPresetSpec,
    options: StandardPresetOptions,
}

impl CustomPreset {
    pub fn new(spec: CustomPresetSpec, options: StandardPresetOptions) -> Self {
        Self { spec, options }
    }

    fn base_preset(&self) -> Box<dyn HarnessPreset> {
        match self.spec.base_preset.trim().to_ascii_lowercase().as_str() {
            "plan" => Box::new(PlanPreset::with_options(self.options.clone())),
            "verify" => Box::new(VerifyPreset::with_options(self.options.clone())),
            "debug" => Box::new(DebugPreset::with_options(self.options.clone())),
            "swarm" => Box::new(SwarmPreset::with_options(self.options.clone())),
            "autopilot" => Box::new(AutopilotPreset::with_options(self.options.clone())),
            "code" | "ptc" => Box::new(CodePreset::with_options(self.options.clone())),
            "freehand" => Box::new(FreehandPreset::new()),
            "research" => Box::new(ResearchPreset::with_options(self.options.clone())),
            "review" => Box::new(ReviewPreset::with_options(self.options.clone())),
            _ => Box::new(StandardPreset::with_options(self.options.clone())),
        }
    }
}

#[async_trait]
impl HarnessPreset for CustomPreset {
    fn info(&self) -> HarnessPresetInfo {
        HarnessPresetInfo {
            id: self.spec.id.clone(),
            name: self.spec.name.clone(),
            description: if self.spec.description.trim().is_empty() {
                format!("Custom preset based on `{}`.", self.spec.base_preset)
            } else {
                self.spec.description.clone()
            },
            readonly: self.spec.readonly
                || self.spec.base_preset.eq_ignore_ascii_case("research")
                || self.spec.base_preset.eq_ignore_ascii_case("review")
                || self.spec.base_preset.eq_ignore_ascii_case("plan"),
            editable_transcript_projection: self
                .spec
                .base_preset
                .eq_ignore_ascii_case("freehand"),
        }
    }

    fn base_system_prompt(&self, session: &KernelSession) -> String {
        let mut prompt = if !self.spec.system_prompt.trim().is_empty() {
            self.spec.system_prompt.clone()
        } else {
            self.base_preset().base_system_prompt(session)
        };
        if !self.spec.append_system_prompt.trim().is_empty() {
            prompt.push_str("\n\n");
            prompt.push_str(self.spec.append_system_prompt.trim());
        }
        prompt
    }

    fn build_tools(&self, session: &KernelSession) -> Vec<Arc<dyn KernelTool>> {
        let mut tools = self.base_preset().build_tools(session);
        if !self.spec.allowed_tools.is_empty() {
            tools.retain(|t| {
                self.spec
                    .allowed_tools
                    .iter()
                    .any(|a| a.eq_ignore_ascii_case(t.name()))
            });
        }
        if !self.spec.blocked_tools.is_empty() {
            tools.retain(|t| {
                !self
                    .spec
                    .blocked_tools
                    .iter()
                    .any(|b| b.eq_ignore_ascii_case(t.name()))
            });
        }
        tools
    }

    fn build_extensions(&self, session: &KernelSession) -> Vec<Arc<dyn KernelExtension>> {
        let mut exts = self.base_preset().build_extensions(session);
        if self.spec.readonly {
            exts.push(Arc::new(ReadOnlyGuardExtension::new(self.spec.id.clone())));
        }
        if !self.spec.verify_commands.is_empty() {
            exts.push(Arc::new(VerifyLoopExtension::new(
                self.spec.verify_commands.clone(),
                3,
            )));
        }
        if !self.spec.allowed_tools.is_empty() || !self.spec.blocked_tools.is_empty() {
            exts.push(Arc::new(CustomToolFilterExtension {
                preset_id: self.spec.id.clone(),
                allowed_tools: self.spec.allowed_tools.clone(),
                blocked_tools: self.spec.blocked_tools.clone(),
            }));
        }
        exts
    }
}

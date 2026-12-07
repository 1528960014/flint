//! `SkillsExtension`: discovers `SKILL.md` skills and serves them on demand via deferred `LoadSkill`.
//!
//! Keeps prompt cache stable by injecting only a compact 1-line-per-skill index on turn 1
//! (`before_turn`) while full `SKILL.md` instructions are fetched via `LoadSkill`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use flint_kernel::{
    BeforeTurnInput, ExtensionMountCtx, KernelExtension, KernelTool, ToolCtx, ToolError,
    ToolExposure, ToolOutput, ToolUpdateSink,
};
use serde_json::{json, Value};

#[derive(Debug, Clone)]
pub struct DiscoveredSkill {
    pub name: String,
    pub description: String,
    pub path: PathBuf,
}

/// Scan candidate skill roots (`<workspace>/.flint/skills`, `<workspace>/.claude/skills`,
/// `~/.flint/skills`, plus any custom roots) for `*/SKILL.md`.
pub fn discover_skills(roots: &[PathBuf]) -> Vec<DiscoveredSkill> {
    let mut by_name: HashMap<String, DiscoveredSkill> = HashMap::new();
    let mut order = Vec::new();

    for root in roots {
        let Ok(entries) = std::fs::read_dir(root) else {
            continue;
        };
        for entry in entries.flatten() {
            let skill_file = entry.path().join("SKILL.md");
            if !skill_file.is_file() {
                continue;
            }
            let Ok(raw) = std::fs::read_to_string(&skill_file) else {
                continue;
            };
            let fallback_name = entry.file_name().to_string_lossy().into_owned();
            let (name, description) = parse_skill_frontmatter(&raw, &fallback_name);
            if !by_name.contains_key(&name) {
                order.push(name.clone());
                by_name.insert(
                    name.clone(),
                    DiscoveredSkill {
                        name,
                        description,
                        path: skill_file,
                    },
                );
            }
        }
    }

    order
        .into_iter()
        .filter_map(|n| by_name.remove(&n))
        .collect()
}

fn parse_skill_frontmatter(raw: &str, fallback_name: &str) -> (String, String) {
    let mut name = fallback_name.to_string();
    let mut description = String::new();
    let trimmed = raw.trim_start();
    if let Some(rest) = trimmed.strip_prefix("---") {
        if let Some(end_idx) = rest.find("\n---") {
            let fm = &rest[..end_idx];
            for line in fm.lines() {
                let line = line.trim();
                if let Some(val) = line.strip_prefix("name:") {
                    let v = val.trim().trim_matches(&['"', '\''][..]);
                    if !v.is_empty() {
                        name = v.to_string();
                    }
                } else if let Some(val) = line.strip_prefix("description:") {
                    let v = val.trim().trim_matches(&['"', '\''][..]);
                    if !v.is_empty() {
                        description = v.to_string();
                    }
                }
            }
        }
    }
    if description.is_empty() {
        description = format!("Skill defined at {fallback_name}/SKILL.md");
    }
    (name, description)
}

pub fn default_skill_roots(workspace_root: &Path) -> Vec<PathBuf> {
    let mut roots = vec![
        workspace_root.join(".flint").join("skills"),
        workspace_root.join(".claude").join("skills"),
    ];
    if let Some(home) = dirs::home_dir() {
        roots.push(home.join(".flint").join("skills"));
    }
    roots
}

struct LoadSkillTool {
    skills: Arc<HashMap<String, DiscoveredSkill>>,
}

#[async_trait]
impl KernelTool for LoadSkillTool {
    fn name(&self) -> &str {
        "LoadSkill"
    }

    fn description(&self) -> String {
        "Load the full `SKILL.md` instructions for a discovered skill by exact name.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "name": { "type": "string", "description": "Exact skill name from the available skills list." }
            },
            "required": ["name"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    async fn execute(
        &self,
        input: Value,
        _ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let name = input
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ToolError::InvalidInput("LoadSkill requires non-empty `name`".into()))?;
        let Some(skill) = self.skills.get(name) else {
            let available: Vec<&str> = self.skills.keys().map(String::as_str).collect();
            return Ok(ToolOutput::error(format!(
                "Unknown skill `{name}`. Available: {}",
                available.join(", ")
            )));
        };
        let body = tokio::fs::read_to_string(&skill.path)
            .await
            .map_err(|e| ToolError::Execution(format!("failed to read {}: {e}", skill.path.display())))?;
        Ok(ToolOutput {
            content_for_llm: body,
            structured_result: Some(json!({
                "name": skill.name,
                "path": skill.path.to_string_lossy(),
            })),
            ..Default::default()
        })
    }
}

pub struct SkillsExtension {
    skills: Vec<DiscoveredSkill>,
    injected: AtomicBool,
}

impl SkillsExtension {
    pub fn from_roots(roots: &[PathBuf]) -> Self {
        Self {
            skills: discover_skills(roots),
            injected: AtomicBool::new(false),
        }
    }

    pub fn for_workspace(workspace_root: &Path) -> Self {
        Self::from_roots(&default_skill_roots(workspace_root))
    }

    pub fn skills(&self) -> &[DiscoveredSkill] {
        &self.skills
    }
}

#[async_trait]
impl KernelExtension for SkillsExtension {
    fn id(&self) -> &str {
        "flint-skills"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        if self.skills.is_empty() {
            return Ok(());
        }
        let map: HashMap<String, DiscoveredSkill> = self
            .skills
            .iter()
            .cloned()
            .map(|s| (s.name.clone(), s))
            .collect();
        ctx.register_tool(Arc::new(LoadSkillTool {
            skills: Arc::new(map),
        }));
        Ok(())
    }

    async fn before_turn(&self, input: &mut BeforeTurnInput) {
        if self.skills.is_empty() || self.injected.swap(true, Ordering::SeqCst) {
            return;
        }
        let mut note = String::from(
            "Available skills (call `LoadSkill` via `CallDeferredTool` before following a matching skill):\n",
        );
        for s in &self.skills {
            note.push_str(&format!("- {}: {}\n", s.name, s.description));
        }
        input.prepended_notes.push(note);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovers_skills_and_parses_yaml_frontmatter() {
        let dir = tempfile::tempdir().unwrap();
        let skill_dir = dir.path().join("rust-audit");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: rust-audit\ndescription: Audit Rust unsafe blocks\n---\n# Body\nCheck unsafe.",
        )
        .unwrap();

        let found = discover_skills(&[dir.path().to_path_buf()]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "rust-audit");
        assert_eq!(found[0].description, "Audit Rust unsafe blocks");
    }
}

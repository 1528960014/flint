//! Built-in subagent `HarnessPreset` definitions + custom `.flint/agents/*.md` discovery.
//!
//! Converges Flint's built-in subagents (`Explore`, `GeneralPurpose`, `ResearchSpecialist`,
//! `ReviewWorker`, `ReviewJudge`, `ReviewFixer`, `SwarmPlanner`, `SwarmWorker`, `SwarmReviewer`,
//! and `Verifier`) onto lightweight `HarnessPreset`s executed as in-process child `KernelSession`s.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;
use flint_kernel::{KernelSession, KernelTool};
use serde::{Deserialize, Serialize};

use crate::preset::{HarnessPreset, HarnessPresetInfo};
use crate::tools::{
    DeleteTool, EditTool, EagerWebFetchTool, ExecCommandTool, FileStatsTool, GlobTool, GrepTool,
    InspectImageTool, LsTool, ReadPdfTool, ReadTool, WebFetchTool, WebSearchTool, WriteTool,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentSpec {
    pub id: String,
    pub name: String,
    pub description: String,
    pub readonly: bool,
    pub enable_web: bool,
    /// Optional model selector (`"primary"`, `"fast"`, concrete model ID, or `None` to inherit parent).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_model: Option<String>,
    pub system_prompt: String,
    pub source: String,
}

impl SubagentSpec {
    pub(crate) fn is_research_specialist(&self) -> bool {
        self.id == "ResearchSpecialist" && self.source == "builtin"
    }
}

pub struct SubagentPreset {
    spec: SubagentSpec,
}

impl SubagentPreset {
    pub fn new(spec: SubagentSpec) -> Self {
        Self { spec }
    }

    pub fn spec(&self) -> &SubagentSpec {
        &self.spec
    }
}

#[async_trait]
impl HarnessPreset for SubagentPreset {
    fn info(&self) -> HarnessPresetInfo {
        HarnessPresetInfo {
            id: self.spec.id.clone(),
            name: self.spec.name.clone(),
            description: self.spec.description.clone(),
            readonly: self.spec.readonly,
            editable_transcript_projection: false,
        }
    }

    fn base_system_prompt(&self, _session: &KernelSession) -> String {
        self.spec.system_prompt.clone()
    }

    fn build_tools(&self, _session: &KernelSession) -> Vec<Arc<dyn KernelTool>> {
        let mut tools: Vec<Arc<dyn KernelTool>> = vec![
            Arc::new(ReadTool),
            Arc::new(GlobTool),
            Arc::new(GrepTool),
            Arc::new(LsTool),
            Arc::new(FileStatsTool),
        ];
        if self.spec.enable_web {
            tools.push(Arc::new(WebSearchTool::eager()));
            tools.push(Arc::new(EagerWebFetchTool(WebFetchTool)));
            tools.push(Arc::new(ReadPdfTool::eager()));
            tools.push(Arc::new(InspectImageTool::eager()));
        }
        if !self.spec.readonly {
            tools.push(Arc::new(EditTool));
            tools.push(Arc::new(WriteTool));
            tools.push(Arc::new(DeleteTool));
            tools.push(Arc::new(ExecCommandTool));
        }
        tools
    }
}

/// Canonical built-in subagent catalog (read-only scouts, verifiers, reviewers, and mutating workers).
pub fn builtin_subagent_specs() -> Vec<SubagentSpec> {
    vec![
        SubagentSpec {
            id: "Explore".into(),
            name: "Explore".into(),
            description: "Fast read-only codebase scout for locating files, symbols, and call graphs.".into(),
            readonly: true,
            enable_web: false,
            preferred_model: Some("fast".into()),
            system_prompt: "You are a fast read-only codebase exploration specialist. Use `Glob`, `Grep`, `Ls`, and `Read` in parallel to answer with exact file paths, line numbers, and concise evidence. Never invent unseen symbols.".into(),
            source: "builtin".into(),
        },
        SubagentSpec {
            id: "GeneralPurpose".into(),
            name: "GeneralPurpose".into(),
            description: "Autonomous full-access worker capable of editing code and running verification commands.".into(),
            readonly: false,
            enable_web: true,
            preferred_model: None,
            system_prompt: "You are an autonomous general-purpose engineering subagent. Complete the assigned subtask cleanly using workspace tools, verify your changes, and report exact files modified and test results.".into(),
            source: "builtin".into(),
        },
        SubagentSpec {
            id: "ResearchSpecialist".into(),
            name: "ResearchSpecialist".into(),
            description: "Read-only WideSearch & DeepSearch scout digesting web pages, GitHub repos, arXiv papers, PDFs, and figures into compact structured Evidence Cards.".into(),
            readonly: true,
            enable_web: true,
            preferred_model: None,
            system_prompt: "You are a read-only Flint WideSearch/DeepSearch scout inheriting the parent session's model. Digest raw web pages, GitHub repos, arXiv papers, PDFs (`ReadPdf`), and charts (`InspectImage`) inside this isolated child context so raw HTML never pollutes the parent. For comparisons, use the exact fixed subject names and shared topics from the parent brief; each card must describe one subject. If WebFetch reports needs_browser, try only the mounted and permitted Slipwing workflow_read_url read tool once for that public URL; if it fails or requires sign-in, record the gap or switch sources. Never use browser actions or sign-in flows. Return only compact structured Evidence Cards (topic, entity, claim, source_url, source_title, locator/page, verbatim short quote, stance: supporting|contradicting|neutral, confidence: high|medium|low, and comparable metric), explicit limitations or missing evidence, and at most 1-2 unverified follow-up leads. Never dump raw page bodies.".into(),
            source: "builtin".into(),
        },
        SubagentSpec {
            id: "ReviewWorker".into(),
            name: "ReviewWorker".into(),
            description: "Read-only code review specialist scanning diffs for bugs, races, and edge cases.".into(),
            readonly: true,
            enable_web: false,
            preferred_model: None,
            system_prompt: "You are a strict read-only code reviewer. Hunt for correctness bugs, security issues, edge cases, and regressions. Report findings with exact file paths, line numbers, severity, and concrete fixes.".into(),
            source: "builtin".into(),
        },
        SubagentSpec {
            id: "ReviewJudge".into(),
            name: "ReviewJudge".into(),
            description: "Read-only adjudicator validating findings and eliminating false positives.".into(),
            readonly: true,
            enable_web: false,
            preferred_model: Some("primary".into()),
            system_prompt: "You are a read-only review adjudicator. Verify each candidate finding directly against source files, filter out false positives, and produce a concise prioritized verdict.".into(),
            source: "builtin".into(),
        },
        SubagentSpec {
            id: "ReviewFixer".into(),
            name: "ReviewFixer".into(),
            description: "Targeted implementation specialist applying verified code-review fixes.".into(),
            readonly: false,
            enable_web: false,
            preferred_model: None,
            system_prompt: "You are a focused code-review fixer. Apply minimal, idiomatic fixes for the confirmed findings, run targeted checks, and report the exact diff summary.".into(),
            source: "builtin".into(),
        },
        SubagentSpec {
            id: "SwarmPlanner".into(),
            name: "SwarmPlanner".into(),
            description: "Read-only architect decomposing large tasks into non-overlapping parallel work slices.".into(),
            readonly: true,
            enable_web: false,
            preferred_model: Some("primary".into()),
            system_prompt: "You are a read-only task decomposition planner. Inspect the codebase and break the objective into clean, non-overlapping slices with explicit file boundaries and verification criteria.".into(),
            source: "builtin".into(),
        },
        SubagentSpec {
            id: "SwarmWorker".into(),
            name: "SwarmWorker".into(),
            description: "Scoped implementation worker executing one isolated slice of a multi-agent plan.".into(),
            readonly: false,
            enable_web: false,
            preferred_model: None,
            system_prompt: "You are a scoped implementation worker. Stay strictly within your assigned files and objective, verify your slice, and return a concise handoff summary.".into(),
            source: "builtin".into(),
        },
        SubagentSpec {
            id: "SwarmReviewer".into(),
            name: "SwarmReviewer".into(),
            description: "Read-only cross-slice integrator reviewing combined changes for contract mismatches.".into(),
            readonly: true,
            enable_web: false,
            preferred_model: None,
            system_prompt: "You are a read-only integration reviewer. Check interfaces across modified files for mismatches, missing exports, and broken invariants.".into(),
            source: "builtin".into(),
        },
        SubagentSpec {
            id: "Verifier".into(),
            name: "Verifier".into(),
            description: "Independent read-only verification agent checking completion claims against real files.".into(),
            readonly: true,
            enable_web: false,
            preferred_model: Some("fast".into()),
            system_prompt: "You are an independent read-only verifier. Independently verify every claimed change and requirement against the workspace files. Explicitly report PASS or FAIL with concrete evidence.".into(),
            source: "builtin".into(),
        },
    ]
}

/// Discover custom Markdown subagents from `<workspace>/.flint/agents/*.md` and `~/.flint/agents/*.md`.
pub fn discover_custom_subagents(workspace_root: &Path) -> Vec<SubagentSpec> {
    let mut dirs_to_scan = vec![workspace_root.join(".flint").join("agents")];
    if let Some(home) = dirs::home_dir() {
        dirs_to_scan.push(home.join(".flint").join("agents"));
    }

    let mut seen: HashMap<String, SubagentSpec> = HashMap::new();
    let mut order = Vec::new();
    for dir in dirs_to_scan {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("md") {
                continue;
            }
            let Ok(raw) = std::fs::read_to_string(&path) else {
                continue;
            };
            if let Some(spec) = parse_custom_subagent_md(&path, &raw) {
                if !seen.contains_key(&spec.id) {
                    order.push(spec.id.clone());
                    seen.insert(spec.id.clone(), spec);
                }
            }
        }
    }
    order.into_iter().filter_map(|id| seen.remove(&id)).collect()
}

fn parse_custom_subagent_md(path: &Path, raw: &str) -> Option<SubagentSpec> {
    let stem = path.file_stem()?.to_str()?.trim().to_string();
    if stem.is_empty() {
        return None;
    }
    let mut id = stem.clone();
    let mut name = stem;
    let mut description = String::new();
    let mut readonly = true;
    let mut enable_web = false;
    let mut preferred_model = None;
    let mut body = raw.trim().to_string();

    if let Some(rest) = raw.trim_start().strip_prefix("---") {
        if let Some(end) = rest.find("\n---") {
            let fm = &rest[..end];
            body = rest[end + 4..].trim().to_string();
            for line in fm.lines() {
                let line = line.trim();
                let Some((k, v)) = line.split_once(':') else {
                    continue;
                };
                let val = v.trim().trim_matches(&['"', '\''][..]);
                match k.trim() {
                    "id" if !val.is_empty() => id = val.to_string(),
                    "name" if !val.is_empty() => name = val.to_string(),
                    "description" if !val.is_empty() => description = val.to_string(),
                    "readonly" => readonly = val.eq_ignore_ascii_case("true"),
                    "web" | "enable_web" => enable_web = val.eq_ignore_ascii_case("true"),
                    "model" if !val.is_empty() && !val.eq_ignore_ascii_case("inherit") => {
                        preferred_model = Some(val.to_string())
                    }
                    _ => {}
                }
            }
        }
    }
    if description.is_empty() {
        description = format!("Custom subagent from {}", path.display());
    }
    if body.is_empty() {
        body = format!("You are the custom subagent `{name}`. {description}");
    }
    Some(SubagentSpec {
        id,
        name,
        description,
        readonly,
        enable_web,
        preferred_model,
        system_prompt: body,
        source: path.to_string_lossy().into_owned(),
    })
}

/// Build the merged subagent catalog (built-ins + workspace/user custom `.flint/agents/*.md`).
pub fn load_subagent_catalog(workspace_root: &Path) -> HashMap<String, SubagentSpec> {
    let mut map = HashMap::new();
    for spec in builtin_subagent_specs() {
        map.insert(spec.id.clone(), spec);
    }
    for custom in discover_custom_subagents(workspace_root) {
        // This built-in is an orchestration contract: do not silently replace
        // its read-only tools, deadline, or evidence-card prompt with a custom agent.
        if custom.id != "ResearchSpecialist" {
            map.insert(custom.id.clone(), custom);
        }
    }
    map
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_builtins_and_custom_markdown_subagents() {
        let dir = tempfile::tempdir().unwrap();
        let agents_dir = dir.path().join(".flint").join("agents");
        std::fs::create_dir_all(&agents_dir).unwrap();
        std::fs::write(
            agents_dir.join("SecurityAudit.md"),
            "---\nname: Security Audit\ndescription: Audits auth flows\nreadonly: true\nmodel: fast\n---\nInspect auth boundaries carefully.",
        )
        .unwrap();

        std::fs::write(
            agents_dir.join("ResearchSpecialist.md"),
            "---
name: Override
readonly: false
---
Override built-in.",
        )
        .unwrap();
        let catalog = load_subagent_catalog(dir.path());
        assert!(catalog["ResearchSpecialist"].is_research_specialist());
        assert!(catalog.contains_key("Explore"));
        assert!(catalog.contains_key("Verifier"));
        let custom = catalog.get("SecurityAudit").expect("custom subagent loaded");
        assert!(custom.readonly);
        assert_eq!(custom.preferred_model.as_deref(), Some("fast"));
        assert!(custom.system_prompt.contains("Inspect auth boundaries"));
    }
}

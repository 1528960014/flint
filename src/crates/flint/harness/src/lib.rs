//! Flint-Harness: Composable Harness Presets, built-in `KernelTool`s, and native Flint extensions
//! mounted onto `flint-kernel`.
//!
//! Zero dependencies on `openbitfun-*`. Connects `flint-kernel` directly in-process to
//! `flint-memory2`, `flint-spark-runtime`, `flint-super-agent`, `Skills`, `MCP`, and in-process
//! subagents (`Explore`, `GeneralPurpose`, `ResearchSpecialist`, `Review*`, `Swarm*`, `Verifier`).

pub mod extensions;
pub mod preset;
pub mod presets;
pub mod tools;

pub use extensions::{
    default_skill_roots, discover_skills, progress, DiscoveredSkill, McpExtension,
    McpExtensionMode, McpToolDescriptor, McpToolInvoker, Memory2Extension, Memory2ExtensionConfig,
    ProgressReminderExtension, ReadOnlyGuardExtension, ShellHooksExtension, SkillsExtension,
    SparkExtension, SubagentExtension, SuperAgentExtension, TranscriptProjectionExtension,
    VerifyLoopExtension, CONFIGURE_VERIFY_CHECKS_TOOL,
};
pub use preset::{HarnessPreset, HarnessPresetInfo, HarnessRegistry};
pub use presets::collab_readonly::collab_workspace_port;
pub use presets::{
    build_readonly_git_command, builtin_subagent_specs, custom_preset_roots,
    detect_slice_overlaps, discover_custom_presets, discover_custom_subagents,
    load_subagent_catalog, save_custom_preset, validate_plan_slug, validate_preset_id,
    AutopilotGoalExtension, AutopilotMilestone, AutopilotPreset, CodePreset,
    CollabReadOnlyGuardExtension, CollabReadOnlyPreset, CreatorPreset,
    CustomPreset, CustomPresetSpec, DebugHypothesis, DebugPreset, DebugProtocolExtension,
    DenyAllMutationsPermissionPort,
    FreehandPreset, HypothesisStatus, MilestoneStatus, PlanDecisionRecord, PlanPreset,
    PlanSessionExtension, ResearchPreset, ReviewPreset, RoomExecutionContext, StandardPreset,
    StandardPresetOptions, SubagentPreset, SubagentSpec, SwarmCoordinatorExtension, SwarmPreset,
    SwarmSlice, VerifyPreset, AUTOPILOT_SYSTEM_PROMPT, CODE_PTC_SYSTEM_PROMPT,
    COLLAB_READONLY_PRESET_ID, COLLAB_READONLY_SYSTEM_PROMPT, CONFIGURE_AUTOPILOT_GOAL_TOOL,
    CREATOR_SYSTEM_PROMPT, DEBUG_LEDGER_TOOL, DEBUG_SYSTEM_PROMPT,
    DEFAULT_MAX_AUTOPILOT_CONTINUES, GIT_INSPECT_TOOL, LIST_CUSTOM_PRESETS_TOOL, LIST_PLANS_TOOL,
    PLANS_REL_DIR, PLAN_SYSTEM_PROMPT, RESEARCH_SYSTEM_PROMPT, REVIEW_SYSTEM_PROMPT,
    SAVE_CUSTOM_PRESET_TOOL, SAVE_PLAN_TOOL, STANDARD_SYSTEM_PROMPT, SWARM_REGISTER_SLICES_TOOL,
    SWARM_SYSTEM_PROMPT, UPDATE_AUTOPILOT_MILESTONE_TOOL, VERIFY_SYSTEM_PROMPT,
};
pub use tools::{
    all_builtin_tool_entries, all_builtin_tools, builtin_tool_names, find_builtin_tool, read_files,
    readonly_builtin_tool_names, transpile_ptc_typescript, AskUserQuestionTool, BashTool,
    BuiltinToolCatalogEntry, DeleteTool, EditTool, ExecCommandTool, FileStatsTool, GlobTool,
    GrepTool, LsTool, ReadFilesTool, ReadTool, RunCodeTool, TodoItem, TodoListState, TodoStatus,
    TodoWriteTool, WebFetchTool, WriteTool, RUN_CODE_TOOL_NAME,
};

/// Embedded prompt for the `/init` slash command that generates or updates `AGENTS.md`.
pub const INIT_AGENTS_MD_PROMPT: &str = "\
The user is asking you to create or update AGENTS.md for this repository. You should analyze this codebase and generate an AGENTS.md file, which will be given to future instances of coding agents to operate in this repository.

Operate conservatively:
- Inspect existing docs and repo structure before writing.
- If AGENTS.md already exists, prefer proposing or applying focused improvements instead of replacing it wholesale.
- Do not run non-readonly commands unless they are necessary to discover documented project commands.
- Do not change project source code or configuration as part of initialization.

What to add:
1. Commands that will be commonly used, such as how to build, lint, and run tests. Include the necessary commands to develop in this codebase, such as how to run a single test.
2. High-level code architecture and structure so that future instances can be productive more quickly. Focus on the \"big picture\" architecture that requires reading multiple files to understand.

Usage notes:
- \"AGENTS.md\", \"CLAUDE.md\", and \".github/copilot-instructions.md\" serves the same purpose. If these files already exist, suggest improvements to them.
- When you make the initial AGENTS.md, do not repeat yourself and do not include obvious instructions like \"Provide helpful error messages to users\", \"Write unit tests for all new utilities\", \"Never include sensitive information (API keys, tokens) in code or commits\".
- Avoid listing every component or file structure that can be easily discovered.
- Don't include generic development practices.
- If there are Cursor rules (in .cursor/rules/ or .cursorrules), make sure to include the important parts.
- If there is a README.md, make sure to include the important parts.
- Do not make up information such as \"Common Development Tasks\", \"Tips for Development\", \"Support and Documentation\" unless this is expressly included in other files that you read.";

/// Build the localized user query and system prompt for `/init` (`AGENTS.md` generation).
pub fn build_init_agents_md_prompt(is_chinese: bool) -> (String, &'static str) {
    let query = if is_chinese {
        "请根据当前项目内容生成或更新 AGENTS.md"
    } else {
        "Please generate or update AGENTS.md so it matches the current project"
    };
    (query.to_string(), INIT_AGENTS_MD_PROMPT)
}

#[cfg(test)]
mod init_agents_md_tests {
    use super::build_init_agents_md_prompt;

    #[test]
    fn init_agents_md_prompt_matches_language() {
        let (zh_q, zh_p) = build_init_agents_md_prompt(true);
        assert!(zh_q.starts_with("请根据当前项目内容"));
        assert!(zh_p.contains("AGENTS.md"));

        let (en_q, en_p) = build_init_agents_md_prompt(false);
        assert!(en_q.starts_with("Please generate or update AGENTS.md"));
        assert_eq!(zh_p, en_p);
    }
}

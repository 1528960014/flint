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
pub use presets::{
    builtin_subagent_specs, custom_preset_roots, discover_custom_presets,
    discover_custom_subagents, load_subagent_catalog, save_custom_preset, validate_preset_id,
    CodePreset, CreatorPreset, CustomPreset, CustomPresetSpec, FreehandPreset, ResearchPreset,
    StandardPreset, StandardPresetOptions, SubagentPreset, SubagentSpec, VerifyPreset,
    CODE_PTC_SYSTEM_PROMPT, CREATOR_SYSTEM_PROMPT, LIST_CUSTOM_PRESETS_TOOL,
    RESEARCH_SYSTEM_PROMPT, SAVE_CUSTOM_PRESET_TOOL, STANDARD_SYSTEM_PROMPT, VERIFY_SYSTEM_PROMPT,
};
pub use tools::{
    read_files, transpile_ptc_typescript, AskUserQuestionTool, BashTool, DeleteTool, EditTool,
    ExecCommandTool, FileStatsTool, GlobTool, GrepTool, LsTool, ReadFilesTool, ReadTool,
    RunCodeTool, TodoItem, TodoListState, TodoStatus, TodoWriteTool, WebFetchTool, WriteTool,
    RUN_CODE_TOOL_NAME,
};

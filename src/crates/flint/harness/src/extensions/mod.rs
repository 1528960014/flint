//! Native `KernelExtension` implementations provided by `flint-harness`.

pub mod mcp;
pub mod memory2;
pub mod progress;
pub(crate) mod progress_core;
pub mod readonly_guard;
pub(crate) mod research_child;
pub mod shell_hooks;
pub mod skills;
pub mod spark;
pub mod subagent;
pub mod super_agent;
pub mod transcript_projection;
pub mod verify_loop;

pub use mcp::{McpExtension, McpExtensionMode, McpToolDescriptor, McpToolInvoker};
pub use memory2::{Memory2Extension, Memory2ExtensionConfig};
pub use progress::ProgressReminderExtension;
pub use readonly_guard::ReadOnlyGuardExtension;
pub use shell_hooks::ShellHooksExtension;
pub use skills::{default_skill_roots, discover_skills, DiscoveredSkill, SkillsExtension};
pub use spark::SparkExtension;
pub use subagent::{
    ChildEventSinkFactory, SubagentExtension, SubagentLinkCallback, SubagentLinkInfo,
    SubagentModelOverrideResolver,
};
pub use super_agent::SuperAgentExtension;
pub use transcript_projection::TranscriptProjectionExtension;
pub use verify_loop::{VerifyLoopExtension, CONFIGURE_VERIFY_CHECKS_TOOL};

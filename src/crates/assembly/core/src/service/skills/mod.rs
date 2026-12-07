//! Skill management service (lifted out of legacy
//! `agentic::tools::implementations::skills` in Phase 5B-4e so Desktop and
//! hosts do not depend on `agent-runtime`).

pub mod builtin;
pub mod catalog;
pub mod contracts;
pub mod mode_overrides;
pub mod policy;
pub mod registry;
pub mod resolver;
#[cfg(feature = "file-watch")]
mod source_cache;
pub mod types;

pub use registry::SkillRegistry;
pub use types::{
    render_loaded_skill_for_assistant, ModeSkillInfo, ModeSkillStateReason, SkillData, SkillInfo,
    SkillLocation, SkillScanDiagnostic, SkillScanReport,
};

/// Get global Skill registry instance
pub fn get_skill_registry() -> &'static SkillRegistry {
    SkillRegistry::global()
}

//! Built-in and user-authored Harness Presets mounted on `flint-kernel`.

pub mod autopilot;
pub mod code;
pub mod collab_readonly;
pub mod creator;
pub mod custom;
pub mod debug;
pub mod freehand;
pub mod plan;
pub mod research;
pub mod review;
pub mod standard;
pub mod subagents;
pub mod swarm;
pub mod verify;

pub use autopilot::{
    AutopilotGoalExtension, AutopilotMilestone, AutopilotPreset, MilestoneStatus,
    AUTOPILOT_SYSTEM_PROMPT, CONFIGURE_AUTOPILOT_GOAL_TOOL, DEFAULT_MAX_AUTOPILOT_CONTINUES,
    UPDATE_AUTOPILOT_MILESTONE_TOOL,
};
pub use code::{CodePreset, CODE_PTC_SYSTEM_PROMPT};
pub use collab_readonly::{
    CollabReadOnlyGuardExtension, CollabReadOnlyPreset, DenyAllMutationsPermissionPort,
    RoomExecutionContext, COLLAB_READONLY_PRESET_ID, COLLAB_READONLY_SYSTEM_PROMPT,
};
pub use creator::{
    CreatorPreset, CREATOR_SYSTEM_PROMPT, LIST_CUSTOM_PRESETS_TOOL, SAVE_CUSTOM_PRESET_TOOL,
};
pub use custom::{
    custom_preset_roots, discover_custom_presets, save_custom_preset, validate_preset_id,
    CustomPreset, CustomPresetSpec,
};
pub use debug::{
    DebugHypothesis, DebugPreset, DebugProtocolExtension, HypothesisStatus, DEBUG_LEDGER_TOOL,
    DEBUG_SYSTEM_PROMPT,
};
pub use freehand::FreehandPreset;
pub use plan::{
    validate_plan_slug, PlanDecisionRecord, PlanPreset, PlanSessionExtension, LIST_PLANS_TOOL,
    PLANS_REL_DIR, PLAN_SYSTEM_PROMPT, SAVE_PLAN_TOOL,
};
pub use research::{ResearchPreset, RESEARCH_SYSTEM_PROMPT};
pub use review::{
    build_readonly_git_command, ReviewPreset, GIT_INSPECT_TOOL, REVIEW_SYSTEM_PROMPT,
};
pub use standard::{StandardPreset, StandardPresetOptions, STANDARD_SYSTEM_PROMPT};
pub use subagents::{
    builtin_subagent_specs, discover_custom_subagents, load_subagent_catalog, SubagentPreset,
    SubagentSpec,
};
pub use swarm::{
    detect_slice_overlaps, SwarmCoordinatorExtension, SwarmPreset, SwarmSlice,
    SWARM_REGISTER_SLICES_TOOL, SWARM_SYSTEM_PROMPT,
};
pub use verify::{VerifyPreset, VERIFY_SYSTEM_PROMPT};

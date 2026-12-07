//! Built-in and user-authored Harness Presets mounted on `flint-kernel`.

pub mod code;
pub mod creator;
pub mod custom;
pub mod freehand;
pub mod research;
pub mod standard;
pub mod subagents;
pub mod verify;

pub use code::{CodePreset, CODE_PTC_SYSTEM_PROMPT};
pub use creator::{
    CreatorPreset, CREATOR_SYSTEM_PROMPT, LIST_CUSTOM_PRESETS_TOOL, SAVE_CUSTOM_PRESET_TOOL,
};
pub use custom::{
    custom_preset_roots, discover_custom_presets, save_custom_preset, validate_preset_id,
    CustomPreset, CustomPresetSpec,
};
pub use freehand::FreehandPreset;
pub use research::{ResearchPreset, RESEARCH_SYSTEM_PROMPT};
pub use standard::{StandardPreset, StandardPresetOptions, STANDARD_SYSTEM_PROMPT};
pub use subagents::{
    builtin_subagent_specs, discover_custom_subagents, load_subagent_catalog, SubagentPreset,
    SubagentSpec,
};
pub use verify::{VerifyPreset, VERIFY_SYSTEM_PROMPT};

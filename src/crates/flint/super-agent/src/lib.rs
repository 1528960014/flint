//! Flint Super-Agent Backend: 3-tier multi-assistant orchestration, unified approval
//! gate with serial Merge Queue, proactive Chief-of-Staff patrol, crash recovery,
//! and 3-tier memory distillation with an optional pluggable vector model switch.

pub mod memory_bridge;
pub mod orchestrator;
pub mod store;
pub mod types;

#[cfg(test)]
mod tests;

pub use memory_bridge::{ChiefMemoryBridge, CHIEF_VECTOR_SECRET_NAME};
pub use orchestrator::{
    build_live_chief_context_prompt, LedgerOnlyMergeExecutor, MergeExecutor, MergeOutcome,
    MergeRequest, SuperAgentCoordinator, WorkerLaunchHook,
};
pub use store::SuperAgentStore;
pub use types::*;

//! Flint Super-Agent Backend: 3-tier multi-assistant orchestration, unified approval
//! gate with serial Merge Queue, proactive Chief-of-Staff patrol, crash recovery,
//! and 3-tier memory distillation with an optional pluggable vector model switch.

pub mod bg_job_patrol;
pub mod memory_bridge;
pub mod orchestrator;
pub mod store;
pub mod types;

#[cfg(test)]
mod tests;

pub use bg_job_patrol::{
    attach_active_jobs, bg_job_dedup_delegation_id, bg_job_failures_dedup_key,
    bg_job_stalled_dedup_key, build_bg_job_alerts, clamp_job_output_line,
    BG_JOB_ALERT_DEDUP_PREFIX, BG_JOB_FAILURES_DEDUP_TAG,
};
pub use memory_bridge::{ChiefMemoryBridge, CHIEF_VECTOR_SECRET_NAME};
pub use orchestrator::{
    AttemptCleanupHook, build_live_chief_context_prompt, compute_workflow_plan_hash,
    compute_workflow_plan_hash_for_draft, LedgerOnlyMergeExecutor, MergeExecutor, MergeOutcome,
    MergeRequest, MissionCheckLaunchOutcome, MissionCheckRunner, NoopMissionCheckRunner,
    RepairContinueHook, SuperAgentCoordinator, VerifyGateAction, WorkerLaunchHook,
};
pub use store::write_scope::{
    audit_workspace_changes, audit_workspace_changes_at_oid, capture_git_tree_snapshot,
    diff_changed_paths_since,
};
pub use store::{AttemptCleanupTarget, DelegationCleanupTarget, SuperAgentStore};
pub use types::*;

//! Flint-Freehand: Thin CLI & ACP v1 adapter shell over `flint-kernel` + `flint-harness`.
//!
//! All physical microkernel primitives (native wire providers, `CallTrace`, `compaction`,
//! `image_budget`, `pricing`, `shell`, `hooks`, `transcript`, `SessionTree`, `DualInputQueue`,
//! `ExtensionRuntime`) now live in `flint-kernel`, while `progress` and `read_files` live in
//! `flint-harness`. This crate preserves 100% public API, CLI, and ACP compatibility while
//! deduplicating ~10k lines of core physics code.

pub mod acp;
pub mod agent;
pub mod mcp_bridge;
pub mod mcp_cli;

pub use flint_harness::{progress, read_files};
pub use flint_kernel::{
    calltrace, compaction, config, hooks, image_budget, pricing, providers, shell, transcript,
};

pub use acp::{
    EnvModelCatalog, FreehandAcpServer, ModelCatalogEntry, ModelCatalogProvider,
    ResolvedModelConfig,
};
pub use agent::{
    AgentControlHandle, AgentError, AgentEvent, AgentObserver, ApprovalDecision, AutoApproveGate,
    BashApprovalGate, FreehandAgent, NoopObserver, TurnOutcome,
};
pub use config::{
    BashPermissionPolicy, CompactionConfig, FreehandConfig, HooksConfig, ModelPricing,
    ProviderKind, SessionMeta, ShellEnvPolicy, DEFAULT_SYSTEM_PROMPT, FREEHAND_VERSION,
};

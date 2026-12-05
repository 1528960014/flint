//! Flint-Freehand: Rust-native minimal high-autonomy agent harness.
//!
//! Built directly on the bitter-lesson principles of Microsoft FreeHand, upgraded with
//! production-grade Rust cross-platform engineering for Flint Desktop & CLI:
//!
//! - Immutable 7-line system prompt (`prompt.md`) + full prompt-cache affinity
//!   (`prompt_cache_key` / `session_id` on OpenAI Responses, rolling 3-end cache breakpoints on
//!   Anthropic Messages, OpenRouter cache markers on Chat Completions)
//! - Native wire-format `transcript.json` with SHA-256 edit detection, `transcript.last_good.json`
//!   rollback on API rejection, lossless out-of-band `CallTrace`, and live cross-provider switching
//! - Universal `bash` tool with Windows Git Bash priority, `win32job` Job Object / Unix
//!   `killpg` process-tree kill, cross-platform `fs2` session locking, and Desktop Smart Approval
//! - Zero-context-tax MCP bridge (`flint-mcp` loopback + `flint-freehand mcp`) supporting Stdio
//!   and Streamable HTTP servers
//! - Built-in in-process & stdio ACP v1 server (`FreehandAcpServer`) with live mid-turn steering

pub mod acp;
pub mod agent;
pub mod calltrace;
pub mod compaction;
pub mod config;
pub mod hooks;
pub mod image_budget;
pub mod mcp_bridge;
pub mod mcp_cli;
pub mod pricing;
pub mod progress;
pub mod providers;
mod read_files;
pub mod shell;
pub mod transcript;

pub use acp::{EnvModelCatalog, FreehandAcpServer, ModelCatalogEntry, ModelCatalogProvider, ResolvedModelConfig};
pub use agent::{
    AgentControlHandle, AgentError, AgentEvent, AgentObserver, ApprovalDecision, AutoApproveGate,
    BashApprovalGate, FreehandAgent, NoopObserver, TurnOutcome,
};
pub use config::{
    BashPermissionPolicy, CompactionConfig, FreehandConfig, HooksConfig, ModelPricing,
    ProviderKind, SessionMeta, ShellEnvPolicy, DEFAULT_SYSTEM_PROMPT, FREEHAND_VERSION,
};

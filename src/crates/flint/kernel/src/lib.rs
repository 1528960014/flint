//! Flint-Kernel: Pure-Rust Pi-inspired physical agent microkernel.
//!
//! Zero dependencies on `openbitfun-*`, Tauri, or ACP. Provides the shared physical engine
//! beneath all Flint Harness presets (`standard`, `freehand`, `code`, `verify`, `research`,
//! `creator`, and custom user presets):
//!
//! - **Native Wire Providers**: OpenAI Responses, Anthropic Messages, OpenAI Chat Completions
//!   (with DeepSeek/Kimi/GLM/MiniMax/Qwen interleaved reasoning preservation), and Google Gemini
//!   Native (`v1beta` with `thoughtSignature` preservation).
//! - **Tree-Structured Session Store (`SessionTree`)**: Append-only JSONL DAG supporting O(1)
//!   branching, rewind, branch summaries, safe-cut compaction, and cross-provider projection.
//! - **Dual Mid-Turn Input Queue (`DualInputQueue`)**: Steering (tool-batch boundary) + Follow-up
//!   (post-settlement chaining) + instant cancellation.
//! - **Unified Tools (`KernelTool` / `ToolRegistry`)**: Eager & cache-preserving Deferred tool
//!   schema loading with scoped registration and concurrent read-only waves.
//! - **Reversible Extension Runtime (`ExtensionRuntime`)**: Cordis-inspired `ScopeId` mount/unmount
//!   and 9 lifecycle hooks (`on_mount`, `on_unmount`, `before_turn`, `transform_context`,
//!   `before_compaction`, `before_tool_call`, `after_tool_call`, `after_turn`, `on_branch_switch`).
//! - **Host Ports (`HostPorts`)**: Clean async dependency-inversion boundaries for Workspace
//!   (local & SSH), Permissions, UserInput, Turn Checkpoints, Model Catalog, and Streaming Events.

pub mod browser_guard;
pub mod calltrace;
pub mod compaction;
pub mod config;
pub mod engine;
pub mod extension;
pub mod hooks;
pub mod image_budget;
pub mod legacy_import;
pub mod ports;
pub mod pricing;
pub mod providers;
pub mod queue;
pub mod session_tree;
pub mod shell;
pub mod tool;
pub mod transcript;

pub use config::{
    bash_tool_specs, unix_now_secs, BashPermissionPolicy, CompactionConfig, FreehandConfig,
    HookSpec, HooksConfig, KernelConfig, ModelPricing, ProviderKind, SendReasoningMode,
    SessionMeta, SessionRuntimeMetrics, ShellEnvPolicy, TokenRates, ToolLatencySummary,
    DEFAULT_SYSTEM_PROMPT, FREEHAND_VERSION, KERNEL_VERSION,
};
pub use engine::{invoke_registered_tool, KernelError, KernelSession, KernelTurnOutcome};
pub use legacy_import::{
    inspect_legacy_session, lazy_import_legacy_session_into_tree, list_legacy_sessions,
    LazyImportOutcome, LegacyDialogTurn, LegacyImportError, LegacyModelRound,
    LegacySessionMetadata, LegacySessionView, LegacyTextItem, LegacyThinkingItem, LegacyToolCall,
    LegacyToolItem, LegacyToolResult, LegacyUserMessage,
};
pub use extension::{
    AfterTurnDecision, BeforeTurnInput, CompactionDirective, ExtensionMountCtx, ExtensionRuntime,
    KernelExtension, PromptFragmentRegistry, ScopeId, ToolCallDecision, TransformContextInput,
};
pub use ports::{
    ApprovalDecision, AutoApprovePermissionPort, CheckpointPort, EventSinkPort,
    ExecCommandRequest, GrepMatch, HostPorts, KernelEvent, LocalWorkspacePort, ModelCatalogEntry,
    ModelCatalogPort, NoopCheckpointPort, NoopEventSink, PermissionIntent, PermissionPort,
    PermissionRequest, ResolvedModelConfig, UserInputPort, UserQuestionItem, UserQuestionOption,
    UserQuestionRequest, UserQuestionResponse, WorkspaceDirEntry, WorkspaceError, WorkspacePort,
    WorkspaceStat,
};
pub use queue::{DualInputQueue, QueuedInput};
pub use session_tree::{
    CheckpointBoundary, DisplayHint, EntryId, SessionEntry, SessionEntryKind, SessionTree,
    SessionTreeError, TreeNodeSummary,
};
pub use tool::{
    noop_update_sink, KernelTool, ToolCtx, ToolError, ToolExposure, ToolOutput, ToolRegistry,
    ToolUpdate, ToolUpdateSink, CALL_DEFERRED_TOOL_NAME, GET_TOOL_SPEC_NAME,
};

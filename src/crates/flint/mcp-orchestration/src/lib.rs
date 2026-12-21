//! M12 — Local Orchestration MCP Server core.
//!
//! One in-process MCP server that exposes the Flint orchestration primitives to
//! the built-in runtime and to external ACP harnesses ([`acp_injection`]),
//! plus a CLI fallback ([`cli_bridge`]) over the exact same backend.
//!
//! Layout:
//!
//! - [`protocol`] — JSON-RPC 2.0 framing, MCP method dispatch, JSON Schema
//!   argument validation, structured error codes, stdio and HTTP/SSE framing.
//! - [`primitives`] — the 5+1 primitive families (`worker_*`, `item_*`,
//!   `new_chat`, `board_post`, Memory 2.0 hooks) as one tool surface over an
//!   [`primitives::OrchestrationBackend`].
//! - [`acp_injection`] — validated, token-scoped config/env entries for Flint
//!   and the external harnesses.
//! - [`cli_bridge`] — subcommand → tool mapping and output formatting.
//!
//! The module is pure Rust with no socket or process side effects: hosts own
//! the loopback listener and the harness spawn. Enable it from `lib.rs` under
//! the same `agent-runtime` feature as `flint_orchestration` (see `WIRING.md`).

pub mod acp_injection;
pub mod cli_bridge;
#[cfg(feature = "flint-memory2")]
pub mod memory2_bridge;
pub mod orchestration;
pub mod primitives;
pub mod protocol;
#[cfg(feature = "flint-memory2")]
pub mod super_agent_bridge;

#[cfg(test)]
mod tests;

#[cfg(feature = "flint-memory2")]
pub use memory2_bridge::{Memory2McpBackend, MemoryRootsSource};
#[cfg(feature = "flint-memory2")]
pub use super_agent_bridge::{
    AssistantWorkspaceResolver, DispatchRequestNormalizer, SuperAgentMcpBackend, WorkerStopHook,
};

pub use acp_injection::{
    authenticate_loopback_token, build_external_injections, build_injection,
    generate_session_token, harness_for_acp_client, loopback_server_for_workspace,
    register_loopback_base, AcpHarness, AcpInjection, ActiveLoopbackEndpoint, FlintMcpTransport,
    InjectionError, InjectionFormat, InjectionRequest,
};
pub use cli_bridge::{
    call_and_render, format_error, format_response, resolve_tool_name, CliOutputFormat,
    FlintCliCall, FlintCliResponse,
};
pub use primitives::{
    BackgroundJobBackend, BoardBudget, BoardLock, BoardPostRequest, BoardPostResponse,
    CollabHandoffRequest, CollabItemAction, CollabItemUpdateRequest, CollabMention,
    CollabPostRequest, CollabPublishArtifactRequest, CollabReadFeedRequest,
    CollabYieldToHumanRequest, FingerprintBrowserBackend, FlintOrchestrationTools,
    ItemAddRequest, ItemCloseRequest, ItemCommentRequest, ItemDetailView, ItemEventView, ItemKey,
    ItemKeyRequest, ItemListFilter, ItemSetRequest, ItemSummary, ItemView, MemoryBackend,
    MemoryForgetRequest, MemoryRecord, MemoryRememberRequest, MemorySearchRequest, NewChatRequest,
    NewChatResponse, OrchestrationBackend, SuperAgentBackend, WeixinBackend, WorkerListFilter,
    WorkerReadRequest, WorkerReadResponse, WorkerSendMode, WorkerSendRequest, WorkerStartRequest,
    WorkerStopRequest, WorkerView, MAX_ADVERSARIAL_ROUNDS,
};
pub use protocol::{
    encode_frame, error_code, object_schema, parse_request, validate_against_schema, McpServer,
    McpToolCallResult, McpToolDefinition, McpToolError, McpTransport, RpcMessage, StdioTransport,
    StreamableHttpFraming, ToolProvider, LATEST_PROTOCOL_VERSION, SERVER_NAME, SERVER_VERSION,
    SUPPORTED_PROTOCOL_VERSIONS,
};

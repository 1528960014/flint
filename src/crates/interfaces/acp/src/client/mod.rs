mod antigravity;
pub mod antigravity_auth;
mod builtin_clients;
mod config;
mod dsh_profile;
mod execution;
mod freehand;
mod history_seed;
mod manager;
mod model_catalog;
mod omp;
mod prompt;
mod remote_capability_store;
mod remote_session;
mod remote_shell;
mod requirements;
mod session_options;
mod session_persistence;
mod snapshot_bridge;
mod stream;
mod tool;
mod tool_card_bridge;
mod transcript;
mod transport;
mod updates;

pub use agent_client_protocol::schema::{ContentBlock, ImageContent};
pub use antigravity::AntigravityCapabilities;
pub use config::{
    AcpClientConfig, AcpClientConfigFile, AcpClientInfo, AcpClientPermissionMode,
    AcpClientRequirementProbe, AcpClientStatus, AcpClientSubagentConfig, AcpClientUpdateStatus,
    AcpRequirementProbeItem, AcpUpdateVerification, RemoteAcpClientRequirementSnapshot,
};
pub use execution::{
    AcpEventCursor, AcpEventProjectionSnapshot, AcpExecutionSnapshot, AcpProjectionJournal,
};
pub use prompt::{capture_prompt_usage, AcpPromptUsage};
pub use manager::{
    confirmed_thought, current_fast_mode, AcpClientPermissionResponse, AcpClientService,
    AcpExtraHttpMcpServer, AcpExtraStdioMcpServer, AcpSessionConfigValue, WorkspaceHttpMcpResolver,
    AcpSessionLaunchOverrides, CreateAcpFlowSessionRecordResponse,
    SetAcpSessionConfigOptionRequest, SetAcpSessionModelRequest,
    SubmitAcpPermissionResponseRequest,
};
pub use session_options::{
    AcpAvailableCommand, AcpPlanEntry, AcpSessionConfigKind, AcpSessionConfigOption,
    AcpSessionConfigSelectOption, AcpSessionContextUsage, AcpSessionModelOption, AcpSessionOptions,
};
pub use session_persistence::AcpFlowSessionBinding;
pub use stream::AcpClientStreamEvent;

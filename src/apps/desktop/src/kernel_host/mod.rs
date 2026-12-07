//! Flint Desktop host adapter bridging `flint-kernel` + `flint-harness` directly to
//! `ConfigService`, Local/Remote SSH workspaces, Git turn checkpoints, and FlowChat `agentic://*`
//! events.

pub mod commit_message;
pub mod event_bridge;
pub mod manager;
pub mod mcp_invoker;
pub mod model_catalog;
pub mod permission_port;
pub mod router;
pub mod workspace_port;

pub use event_bridge::TurnStartMetadata;
pub use manager::{DesktopKernelManager, KernelSessionSummary, OpenKernelSessionRequest};
pub use router::{EngineRoute, EnvEngineOverride, RouteDecisionInput, SessionEngineRouter};

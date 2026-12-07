//! MCP adapter module
//!
//! Adapts MCP resources, prompts, and tools to OpenBitFun's runtime.

mod context;
mod policy;
mod prompt;
mod resource;
#[cfg(feature = "tools-mcp")]
mod tool;

pub use context::MCPContextProvider;
pub use openbitfun_services_integrations::mcp::adapter::MCPContextEnhancer as ContextEnhancer;
pub(crate) use policy::{workspace_route_key, MCPToolContextPolicy, MCPWorkspaceToolRoute};
pub use prompt::PromptAdapter;
pub use resource::ResourceAdapter;
#[cfg(feature = "tools-mcp")]
pub use tool::MCPToolAdapter;

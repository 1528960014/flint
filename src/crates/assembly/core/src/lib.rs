#![allow(non_snake_case)]
#![recursion_limit = "256"]
//! Compatibility facade and full product runtime assembly.
//!
//! New implementation code should live in owner crates under `src/crates/*`.
//! This crate re-exports legacy paths and wires the full OpenBitFun product runtime.

#[cfg(feature = "agent-runtime")]
pub mod agentic; // Agent system, tool system, and product runtime orchestration
#[cfg(feature = "flint-automations")]
pub mod flint_automations;
#[cfg(feature = "flint-channel-sync")]
pub use flint_channel_sync;
#[cfg(feature = "flint-checkpoint")]
pub mod flint_checkpoint;
#[cfg(feature = "flint-orchestration")]
pub use flint_items;
#[cfg(feature = "flint-orchestration")]
pub use flint_mcp_orchestration;
#[cfg(feature = "flint-memory2")]
pub use flint_memory2;
#[cfg(feature = "flint-memory2")]
pub use flint_super_agent;
#[cfg(feature = "flint-orchestration")]
pub use flint_mcp_orchestration::orchestration as flint_orchestration;
#[cfg(any(feature = "flint-spark-runtime", feature = "tools-miniapp"))]
pub use flint_spark_runtime;
pub mod infrastructure; // AI clients, storage, logging, events
pub mod legacy_migration;
#[cfg(any(feature = "flint-spark-runtime", feature = "tools-miniapp"))]
pub mod spark;
#[cfg(feature = "agent-runtime")]
pub mod native_hooks;
#[cfg(all(test, feature = "agent-runtime"))]
mod native_hooks_tests;
#[cfg(feature = "plugin-source")]
pub mod plugin_source;
#[cfg(feature = "agent-runtime")]
pub mod product_assembly;
#[cfg(all(test, feature = "product-full"))]
mod product_assembly_tests;
#[cfg(feature = "agent-runtime")]
pub mod product_runtime;
#[cfg(feature = "workspace-runtime")]
pub mod runtime_ownership;
#[cfg(all(test, feature = "workspace-runtime"))]
mod runtime_ownership_tests;
pub mod service; // Workspace, Config, FileSystem, Terminal, Git
#[cfg(feature = "agent-runtime")]
pub(crate) mod service_agent_runtime;
pub mod util; // General types, errors, helper functions

#[cfg(feature = "remote-connect")]
pub use openbitfun_services_integrations::remote_connect::{
    LocalModelsDevCatalogs, RemoteModelCatalog as AIModelCatalog,
};

#[cfg(feature = "agent-runtime")]
pub fn get_builtin_ai_provider_catalog() -> openbitfun_core_types::ProviderCatalog {
    infrastructure::ai::provider_catalog::resolve_builtin_provider_catalog(
        None,
        "openbitfun-builtin".to_string(),
        openbitfun_core_types::ProviderCatalogSource::OpenBitFun,
    )
}

/// Model catalog for an in-process local reader.
///
/// This machine's own models.dev projections are included: TUI/app-server
/// projections and the plugin host render them from the same process. A catalog
/// that crosses a machine boundary must use [`get_remote_model_catalog`]
/// instead, or a peer would ship a multi-MiB copy of the public catalog.
#[cfg(feature = "remote-connect")]
pub async fn get_ai_model_catalog() -> Result<AIModelCatalog, String> {
    service::remote_connect::load_host_model_catalog(true).await
}

/// Model catalog for a caller on another machine: configured models, defaults
/// and the session selection, with the models.dev bodies left out.
///
/// Every host keeps its own refreshed models.dev snapshot, so a controller
/// enriches its own Model Settings surface locally through
/// [`get_local_models_dev_catalogs`] instead of pulling the peer's copy.
#[cfg(feature = "remote-connect")]
pub async fn get_remote_model_catalog() -> Result<AIModelCatalog, String> {
    service::remote_connect::load_host_model_catalog(false).await
}

/// This machine's own models.dev projections, for a controller that renders
/// Model Settings while a peer is selected.
#[cfg(feature = "remote-connect")]
pub async fn get_local_models_dev_catalogs() -> Result<LocalModelsDevCatalogs, String> {
    service::remote_connect::load_local_models_dev_catalogs().await
}

/// Project against the last valid local snapshot; resolving a model never needs network IO.
#[cfg(feature = "model-catalog")]
pub async fn project_local_model_reasoning(
    model: &service::config::types::AIModelConfig,
) -> openbitfun_core_types::ReasoningCatalogProjection {
    use infrastructure::ai::reasoning_catalog as catalog;
    let local = catalog::load_models_dev_reasoning_catalog_without_refresh().await;
    catalog::project_model_reasoning_catalog(model, local.catalog.as_deref())
}

#[cfg(feature = "model-catalog")]
pub fn catalog_request_options(
    model: &service::config::types::AIModelConfig,
    projection: openbitfun_core_types::ReasoningCatalogProjection,
) -> openbitfun_ai_adapters::providers::catalog_request::CatalogRequestOptions {
    let endpoint = model
        .request_url
        .as_deref()
        .filter(|url| !url.trim().is_empty())
        .unwrap_or(&model.base_url);
    openbitfun_ai_adapters::providers::catalog_request::CatalogRequestOptions {
        provider: openbitfun_ai_adapters::models_dev::catalog_protocol(
            &model.provider.trim().to_ascii_lowercase(),
            endpoint,
        )
        .to_string(),
        model: model.model_name.clone(),
        url: endpoint.to_owned(),
        projection,
        off_strategy: model.reasoning_off_strategy.clone(),
        custom_body: model
            .custom_request_body
            .as_deref()
            .and_then(|body| serde_json::from_str(body).ok()),
        trim: model.custom_request_body_mode.as_deref() == Some("trim"),
    }
}

#[cfg(feature = "model-catalog")]
pub async fn project_ai_model_reasoning_catalog(
    request: openbitfun_core_types::ReasoningCatalogProjectionRequest,
) -> openbitfun_core_types::ReasoningCatalogProjection {
    infrastructure::ai::reasoning_catalog::project_reasoning_catalog_request(request).await
}

#[cfg(feature = "model-catalog")]
pub async fn get_models_dev_catalog_status() -> openbitfun_core_types::ModelsDevCatalogStatus {
    infrastructure::ai::reasoning_catalog::get_models_dev_catalog_status().await
}

#[cfg(feature = "model-catalog")]
pub async fn refresh_models_dev_catalog_now(
) -> Result<openbitfun_core_types::ModelsDevRefreshResult, String> {
    infrastructure::ai::reasoning_catalog::refresh_models_dev_catalog_now().await
}

// Export main types
pub use openbitfun_runtime_ports as runtime_ports;
pub use util::errors::*;
pub use util::types::*;

// Export service layer components
pub use service::config::{ConfigManager, ConfigService};
#[cfg(feature = "workspace-runtime")]
pub use service::workspace::{WorkspaceManager, WorkspaceProvider, WorkspaceService};

// Export infrastructure components
#[cfg(feature = "ai-adapter-runtime")]
pub use infrastructure::ai::AIClient;
#[cfg(feature = "runtime-services")]
pub use infrastructure::events::BackendEventManager;

// Export Agentic service core types
#[cfg(feature = "agent-runtime")]
pub use agentic::{
    core::{Message, Session},
    // NOTE: agentic::core::DialogTurn / ModelRound used to be re-exported here
    // but were dead code (never persisted, never read). On-disk shape lives in
    // service::session::{DialogTurnData, ModelRoundData}; lifecycle state is
    // tracked through SessionState + TurnStatus.
    events::{AgenticEvent, EventQueue, EventRouter},
    execution::{ExecutionEngine, StreamProcessor},
    tools::{Tool, ToolPipeline},
};

// Export ToolRegistry separately.
#[cfg(feature = "agent-runtime")]
pub use agentic::tools::registry::ToolRegistry;

// Version information
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const CORE_NAME: &str = "OpenBitFun Core";

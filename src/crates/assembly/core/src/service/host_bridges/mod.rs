//! Product host bridges & lightweight shared runtime registries lifted out of the legacy
//! `agentic` module (Phase 5B-4) so Desktop and other hosts do not depend on `agent-runtime`.

pub mod account_login_capability;
pub mod computer_use_capability;
pub mod desktop_card_host;
pub mod frontend_workbench_host;
pub mod image_context;
pub mod inline_figure;
#[cfg(any(feature = "flint-spark-runtime", feature = "tools-miniapp"))]
pub mod miniapp_surface;
pub mod model_routing;
pub mod runtime_uri;
pub mod side_question;
pub mod user_input_manager;

pub use image_context::{
    create_image_context_provider, format_image_context_reference, get_image_context,
    remove_image_context, store_image_context, store_image_contexts, GlobalImageContextProvider,
    ImageContextProvider, ImageContextProviderRef,
};

/// Image attachment payload passed from UI / ACP / Spark turns (lifted out of legacy
/// `agentic::image_analysis::types::ImageContextData`).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ImageContextData {
    /// Image ID
    pub id: String,
    /// Image file path (local file)
    pub image_path: Option<String>,
    /// Base64 encoded image data (clipboard/temporary file)
    pub data_url: Option<String>,
    /// MIME type
    pub mime_type: String,
    /// Metadata
    pub metadata: Option<serde_json::Value>,
}

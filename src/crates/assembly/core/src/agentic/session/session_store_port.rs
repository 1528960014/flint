//! Compatibility shim re-exporting [`CoreSessionStorePort`] from
//! `crate::service::session::session_store_port` and adding the legacy
//! `SessionConfig` convenience method while `agent-runtime` is still present.

use std::path::PathBuf;

use openbitfun_runtime_ports::{
    SessionStoragePathRequest, SessionStoragePathResolution, SessionStorePort,
};

use crate::agentic::core::SessionConfig;

pub use crate::service::session::CoreSessionStorePort;

impl CoreSessionStorePort {
    pub async fn resolve_storage_path_for_config(
        config: &SessionConfig,
    ) -> Option<SessionStoragePathResolution> {
        if let Some(id) = config.workspace_id.as_deref() {
            return Self::default().resolve_workspace_storage(id).await.ok();
        }
        let workspace_path = config.workspace_path.as_ref()?;
        let request = SessionStoragePathRequest {
            workspace_path: PathBuf::from(workspace_path),
            remote_connection_id: config.remote_connection_id.clone(),
            remote_ssh_host: config.remote_ssh_host.clone(),
        };
        Self::default()
            .resolve_session_storage_path(request)
            .await
            .ok()
    }
}

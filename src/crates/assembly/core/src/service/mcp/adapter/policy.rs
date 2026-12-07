//! Workspace-scoped MCP tool routing policy (zero `agent-runtime` dependency).

use std::collections::{BTreeSet, HashMap};
use std::sync::RwLock;

/// Workspace routing identity. Filesystem projections must never enter this key.
pub(crate) fn workspace_route_key(workspace_id: Option<&str>) -> String {
    workspace_id
        .map(|id| format!("workspace:{id}"))
        .unwrap_or_else(|| "<global>".to_string())
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct MCPWorkspaceToolRoute {
    pub active_external_server_ids: BTreeSet<String>,
    pub suppressed_native_server_ids: BTreeSet<String>,
}

#[derive(Debug, Default)]
pub(crate) struct MCPToolContextPolicy {
    routes: RwLock<HashMap<String, MCPWorkspaceToolRoute>>,
}

impl MCPToolContextPolicy {
    pub(crate) fn replace_route(&self, workspace_key: String, route: MCPWorkspaceToolRoute) {
        let mut routes = self.routes.write().expect("MCP route lock poisoned");
        if route == MCPWorkspaceToolRoute::default() {
            routes.remove(&workspace_key);
        } else {
            routes.insert(workspace_key, route);
        }
    }

    pub(crate) fn server_available_for_route(
        &self,
        server_id: &str,
        external_workspace_scope: Option<&str>,
        workspace_key: Option<&str>,
        remote: bool,
    ) -> bool {
        if let Some(expected_workspace) = external_workspace_scope {
            if remote || workspace_key != Some(expected_workspace) {
                return false;
            }
            return self
                .routes
                .read()
                .expect("MCP route lock poisoned")
                .get(expected_workspace)
                .is_some_and(|route| route.active_external_server_ids.contains(server_id));
        }
        if remote {
            return true;
        }
        let Some(workspace_key) = workspace_key else {
            return true;
        };
        !self
            .routes
            .read()
            .expect("MCP route lock poisoned")
            .get(workspace_key)
            .is_some_and(|route| route.suppressed_native_server_ids.contains(server_id))
    }
}

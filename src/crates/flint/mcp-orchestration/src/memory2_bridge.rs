//! Bridge connecting `flint_memory2` into `flint_mcp_orchestration::MemoryBackend`
//! so every ACP harness and the built-in runtime share one local Flint
//! Orchestration MCP Server for both orchestration and Memory 2.0 tools.

use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Value};

use crate::primitives::{
    MemoryBackend, MemoryForgetRequest, MemoryRecord, MemoryRememberRequest, MemorySearchRequest,
};
use crate::protocol::McpToolError;
use flint_memory2::engine::{MemoryEngine, MemorySecretStore};
use flint_memory2::mcp_tools::{
    handle_tool_call, TOOL_MEMORY_FORGET, TOOL_MEMORY_REMEMBER, TOOL_MEMORY_SEARCH,
};
use flint_memory2::types::MemoryRoots;

/// Resolves [`MemoryRoots`] for each MCP memory tool invocation.
pub enum MemoryRootsSource {
    /// Fixed roots (useful for tests or explicit host-pinned views).
    Static(MemoryRoots),
    /// Resolve standard host roots dynamically from workspace / assistant / session context.
    Dynamic {
        workspace: Option<PathBuf>,
        is_assistant_workspace: bool,
        assistant_id: Option<String>,
        session_id: Option<String>,
    },
}

/// [`MemoryBackend`] backed by [`MemoryEngine`] and [`flint_memory2::mcp_tools`].
pub struct Memory2McpBackend {
    source: MemoryRootsSource,
    secrets: Option<Arc<dyn MemorySecretStore>>,
}

impl Memory2McpBackend {
    pub fn from_roots(roots: MemoryRoots) -> Self {
        Self {
            source: MemoryRootsSource::Static(roots),
            secrets: None,
        }
    }

    pub fn from_host_context(
        workspace: Option<PathBuf>,
        assistant_id: Option<String>,
        session_id: Option<String>,
    ) -> Self {
        let is_assistant_workspace = workspace.as_deref().is_some_and(|path| {
            flint_host_paths::try_resolve_host_paths()
                .map(|pm| pm.is_local_assistant_workspace_path(&path.to_string_lossy()))
                .unwrap_or(false)
        });
        Self::from_workspace_context(workspace, is_assistant_workspace, assistant_id, session_id)
    }

    pub fn from_workspace_context(
        workspace: Option<PathBuf>,
        is_assistant_workspace: bool,
        assistant_id: Option<String>,
        session_id: Option<String>,
    ) -> Self {
        Self {
            source: MemoryRootsSource::Dynamic {
                workspace,
                is_assistant_workspace,
                assistant_id,
                session_id,
            },
            secrets: None,
        }
    }

    pub fn with_secrets(mut self, secrets: Arc<dyn MemorySecretStore>) -> Self {
        self.secrets = Some(secrets);
        self
    }

    fn open_engine(&self) -> Result<MemoryEngine, McpToolError> {
        let roots = match &self.source {
            MemoryRootsSource::Static(roots) => roots.clone(),
            MemoryRootsSource::Dynamic {
                workspace,
                is_assistant_workspace,
                assistant_id,
                session_id,
            } => MemoryEngine::roots_for_workspace(
                workspace.as_deref(),
                *is_assistant_workspace,
                assistant_id.as_deref(),
                session_id.as_deref(),
            )
            .map_err(|err| McpToolError::unavailable(err.to_string()))?,
        };
        match &self.secrets {
            Some(secrets) => MemoryEngine::open_cached_with_secrets(roots, Arc::clone(secrets)),
            None => MemoryEngine::open_cached(roots),
        }
        .map_err(|err| McpToolError::internal(err.to_string()))
    }
}

fn run_async<F, T>(future: F) -> Result<T, McpToolError>
where
    F: Future<Output = T> + Send + 'static,
    T: Send + 'static,
{
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        match handle.runtime_flavor() {
            tokio::runtime::RuntimeFlavor::MultiThread => {
                Ok(tokio::task::block_in_place(|| handle.block_on(future)))
            }
            _ => std::thread::spawn(move || {
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map_err(|err| McpToolError::internal(format!("tokio runtime: {err}")))?;
                Ok(rt.block_on(future))
            })
            .join()
            .map_err(|_| McpToolError::internal("memory worker thread panicked"))?,
        }
    } else {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|err| McpToolError::internal(format!("tokio runtime: {err}")))?;
        Ok(rt.block_on(future))
    }
}

impl MemoryBackend for Memory2McpBackend {
    fn memory_search(
        &self,
        request: MemorySearchRequest,
    ) -> Result<Vec<MemoryRecord>, McpToolError> {
        let engine = self.open_engine()?;
        let mut args = serde_json::Map::new();
        args.insert("query".to_string(), Value::String(request.query));
        if let Some(limit) = request.limit {
            args.insert("limit".to_string(), Value::from(limit.clamp(1, 50)));
        }
        if let Some(scope) = request.scope {
            args.insert("scope".to_string(), Value::String(scope));
        }
        let arguments = Value::Object(args);
        let result =
            run_async(
                async move { handle_tool_call(&engine, TOOL_MEMORY_SEARCH, &arguments).await },
            )?
            .map_err(|err| McpToolError::internal(err.to_string()))?;

        let hits = result
            .get("hits")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let records = hits
            .into_iter()
            .filter_map(|hit| {
                let entry = hit.get("entry")?;
                let id = entry.get("id")?.as_str()?.to_string();
                let text = entry.get("text")?.as_str()?.to_string();
                let score = hit.get("score").and_then(Value::as_f64).unwrap_or(0.0) as f32;
                let tags = entry
                    .get("tags")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default();
                Some(MemoryRecord {
                    id,
                    text,
                    score,
                    tags,
                })
            })
            .collect();
        Ok(records)
    }

    fn memory_remember(
        &self,
        request: MemoryRememberRequest,
    ) -> Result<MemoryRecord, McpToolError> {
        let engine = self.open_engine()?;
        let mut args = serde_json::Map::new();
        args.insert("text".to_string(), Value::String(request.text));
        if !request.tags.is_empty() {
            args.insert("tags".to_string(), json!(request.tags));
        }
        if let Some(scope) = request.scope {
            args.insert("scope".to_string(), Value::String(scope));
        }
        let arguments = Value::Object(args);
        let result =
            run_async(
                async move { handle_tool_call(&engine, TOOL_MEMORY_REMEMBER, &arguments).await },
            )?
            .map_err(|err| McpToolError::invalid_params(err.to_string()))?;

        let entry = result
            .get("entry")
            .ok_or_else(|| McpToolError::internal("memory_remember did not return an entry"))?;
        let id = entry
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| McpToolError::internal("memory entry missing id"))?
            .to_string();
        let text = entry
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let tags = entry
            .get("tags")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        Ok(MemoryRecord {
            id,
            text,
            score: 1.0,
            tags,
        })
    }

    fn memory_forget(&self, request: MemoryForgetRequest) -> Result<bool, McpToolError> {
        let engine = self.open_engine()?;
        let arguments = json!({ "id": request.id });
        let result =
            run_async(
                async move { handle_tool_call(&engine, TOOL_MEMORY_FORGET, &arguments).await },
            )?
            .map_err(|err| McpToolError::invalid_params(err.to_string()))?;
        Ok(result
            .get("forgotten")
            .and_then(Value::as_bool)
            .unwrap_or(false))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flint_memory2::InMemorySecretStore;
    use tempfile::TempDir;

    #[test]
    fn memory2_mcp_bridge_roundtrips_remember_search_and_forget() {
        let dir = TempDir::new().expect("tempdir");
        let roots = MemoryRoots::new(dir.path().join("global"));
        let backend =
            Memory2McpBackend::from_roots(roots).with_secrets(Arc::new(InMemorySecretStore::new()));

        let saved = backend
            .memory_remember(MemoryRememberRequest {
                text: "Always prefer rust-lld on Windows builds".to_string(),
                tags: vec!["build".to_string()],
                scope: Some("global".to_string()),
            })
            .expect("remember");
        assert!(!saved.id.is_empty());

        let hits = backend
            .memory_search(MemorySearchRequest {
                query: "rust-lld Windows".to_string(),
                limit: Some(5),
                scope: Some("global".to_string()),
            })
            .expect("search");
        assert!(
            hits.iter().any(|hit| hit.id == saved.id),
            "expected saved memory in search results: {hits:?}"
        );

        let forgotten = backend
            .memory_forget(MemoryForgetRequest {
                id: saved.id.clone(),
            })
            .expect("forget");
        assert!(forgotten);

        let forgotten_again = backend
            .memory_forget(MemoryForgetRequest { id: saved.id })
            .expect("idempotent forget");
        assert!(!forgotten_again);
    }
}

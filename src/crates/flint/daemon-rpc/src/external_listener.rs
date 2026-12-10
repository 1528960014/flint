//! The standalone listener exposes only its implemented, grant-scoped reads.
//! It never forwards arbitrary HTTP input to the local RPC router.
use super::{sha256_hex, DesktopExternalControlPersisted, InfraExtStore};
use axum::{
    extract::{OriginalUri, State},
    http::{header, HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde_json::json;
use std::sync::{Arc, Weak};
use tokio::{net::TcpListener, task::JoinHandle};

#[derive(Default)]
pub(super) struct Listener {
    port: Option<u16>,
    generation: u64,
    task: Option<JoinHandle<()>>,
    pub(super) error: Option<String>,
}
impl Drop for Listener {
    fn drop(&mut self) {
        if let Some(task) = &self.task {
            task.abort();
        }
    }
}

impl Listener {
    pub(super) fn listening(&self) -> bool {
        self.task.as_ref().is_some_and(|t| !t.is_finished())
    }
    pub(super) async fn stop(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        if let Some(task) = self.task.take() {
            task.abort();
            let _ = task.await;
        }
        self.port = None;
        self.error = None;
    }
    pub(super) async fn reconcile(
        &mut self,
        store: &Arc<InfraExtStore>,
        settings: &DesktopExternalControlPersisted,
        retry: bool,
    ) {
        if !settings.enabled {
            self.stop().await;
            return;
        }
        if self.port == Some(settings.port) {
            if self.listening() {
                return;
            }
            if !retry {
                self.error.get_or_insert_with(|| "Listener stopped".into());
                return;
            }
        }
        self.stop().await;
        self.port = Some(settings.port);
        let socket = match TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, settings.port)).await {
            Ok(socket) => socket,
            Err(e) => {
                self.error = Some(format!("Cannot listen on 127.0.0.1:{}: {e}", settings.port));
                return;
            }
        };
        let host = Endpoint(Arc::downgrade(store), self.generation, settings.port);
        let app = Router::new()
            .route("/v1/capabilities", get(read).options(read))
            .route("/v1/workspaces", get(read).options(read))
            .with_state(host);
        self.task = Some(tokio::spawn(async move {
            if let Err(e) = axum::serve(socket, app).await {
                log::warn!("External control listener stopped: {e}");
            }
        }));
    }
}

#[derive(Clone)]
struct Endpoint(Weak<InfraExtStore>, u64, u16);

async fn read(
    State(host): State<Endpoint>,
    method: Method,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let Some(store) = host.0.upgrade() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let settings = store.external_control.lock().await;
    if !settings.enabled || store.listener.lock().await.generation != host.1 {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let authority = format!("127.0.0.1:{}", host.2);
    if headers.get(header::HOST).and_then(|h| h.to_str().ok()) != Some(authority.as_str()) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let origin = headers.get(header::ORIGIN);
    let Ok(origin_value) = origin.map(|v| v.to_str()).transpose() else {
        return StatusCode::FORBIDDEN.into_response();
    };
    let mut response = if method == Method::OPTIONS {
        if origin_value.is_none()
            || !settings
                .grants
                .iter()
                .any(|g| g.origin.as_deref() == origin_value)
        {
            return StatusCode::FORBIDDEN.into_response();
        }
        StatusCode::NO_CONTENT.into_response()
    } else {
        let token_hash = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .map(|v| sha256_hex(v.as_bytes()));
        let Some(grant) = settings.grants.iter().find(|g| {
            token_hash.is_some()
                && g.token_hash == token_hash
                && (origin_value.is_none() || g.origin.as_deref() == origin_value)
        }) else {
            return StatusCode::UNAUTHORIZED.into_response();
        };
        if uri.path() == "/v1/workspaces" {
            let ids = grant.workspace_ids.clone();
            drop(settings);
            let rows: Vec<_> = store
                .workspace_store
                .get_opened()
                .await
                .into_iter()
                .filter(|w| !w.has_remote_identity() && ids.contains(&w.id))
                .map(|w| json!({"id": w.id, "name": w.name}))
                .collect();
            Json(json!({"workspaces":rows})).into_response()
        } else {
            Json(
                json!({"version":1, "executionHost":"desktop", "workspaceKinds":["localProject"],
                "operations":["workspaces"]}),
            )
            .into_response()
        }
    };
    if let Some(origin) = origin {
        let h = response.headers_mut();
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
        h.insert(header::VARY, "Origin".parse().unwrap());
        h.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            "Authorization".parse().unwrap(),
        );
        h.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            "GET, OPTIONS".parse().unwrap(),
        );
    }
    response
}

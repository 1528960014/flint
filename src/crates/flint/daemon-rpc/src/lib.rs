//! Host-agnostic NDJSON JSON-RPC 2.0 stdio daemon runtime for Flint's
//! Electron desktop shell.
//!
//! Wire contract matches `src/apps/electron/src/protocol.ts` and
//! `src/apps/electron/src/daemonClient.ts` 1-to-1:
//! - Request:      `{"jsonrpc":"2.0","id":"...","method":"snake_case_cmd","params":{...}}`
//! - Response:     `{"jsonrpc":"2.0","id":"...","result":...}` or `{"jsonrpc":"2.0","id":"...","error":{"code":-32000,"message":"..."}}`
//! - Notification: `{"jsonrpc":"2.0","method":"host/event","params":{"event":"...","payload":...}}`

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{broadcast, Mutex};

pub mod config;
pub mod filesystem;
pub mod git;
pub mod i18n;
pub mod sessions;
pub mod system;
pub mod workspace;

pub const PROTOCOL_VERSION: u32 = 1;
pub const JSONRPC_VERSION: &str = "2.0";

pub const ERR_PARSE: i32 = -32700;
pub const ERR_INVALID_REQUEST: i32 = -32600;
pub const ERR_METHOD_NOT_FOUND: i32 = -32601;
pub const ERR_COMMAND_FAILED: i32 = -32000;

/// Canonical host-to-UI event envelope shared with `openbitfun-desktop::host_events`
/// and `src/apps/electron/src/protocol.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HostEventEnvelope {
    pub event: String,
    pub payload: Value,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RpcRequestFrame {
    pub jsonrpc: String,
    pub id: String,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcErrorObject {
    pub code: i32,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcResponseFrame {
    pub jsonrpc: &'static str,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcErrorObject>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcNotificationFrame {
    pub jsonrpc: &'static str,
    pub method: &'static str,
    pub params: HostEventEnvelope,
}

/// Broadcast bus for host events pushed from Rust handlers to the Electron shell.
#[derive(Clone)]
pub struct DaemonEventBus {
    sender: broadcast::Sender<HostEventEnvelope>,
}

impl DaemonEventBus {
    pub fn new(capacity: usize) -> Self {
        let (sender, _) = broadcast::channel(capacity.max(32));
        Self { sender }
    }

    pub fn emit(&self, event: impl Into<String>, payload: Value) {
        if self.sender.receiver_count() > 0 {
            let _ = self.sender.send(HostEventEnvelope {
                event: event.into(),
                payload,
            });
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<HostEventEnvelope> {
        self.sender.subscribe()
    }
}

pub type BoxCommandFuture = Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;
pub type CommandHandler = Arc<dyn Fn(Value, DaemonEventBus) -> BoxCommandFuture + Send + Sync>;

/// Thread-safe snake_case command router mirroring desktop `#[tauri::command]` names.
#[derive(Clone, Default)]
pub struct DaemonRouter {
    handlers: HashMap<String, CommandHandler>,
}

impl DaemonRouter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register<F, Fut>(&mut self, command: impl Into<String>, handler: F)
    where
        F: Fn(Value, DaemonEventBus) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Value, String>> + Send + 'static,
    {
        self.handlers.insert(
            command.into(),
            Arc::new(move |params, events| Box::pin(handler(params, events))),
        );
    }

    pub fn registered_commands(&self) -> Vec<String> {
        let mut names: Vec<String> = self.handlers.keys().cloned().collect();
        names.sort();
        names
    }

    pub async fn dispatch(&self, method: &str, params: Value, events: DaemonEventBus) -> RpcResponseFrame {
        self.dispatch_with_id(String::new(), method, params, events)
            .await
    }

    pub async fn dispatch_with_id(
        &self,
        id: String,
        method: &str,
        params: Value,
        events: DaemonEventBus,
    ) -> RpcResponseFrame {
        let Some(handler) = self.handlers.get(method) else {
            return RpcResponseFrame {
                jsonrpc: JSONRPC_VERSION,
                id,
                result: None,
                error: Some(RpcErrorObject {
                    code: ERR_METHOD_NOT_FOUND,
                    message: format!("Unknown daemon command '{method}'"),
                    data: None,
                }),
            };
        };

        match handler(params, events).await {
            Ok(result) => RpcResponseFrame {
                jsonrpc: JSONRPC_VERSION,
                id,
                result: Some(result),
                error: None,
            },
            Err(message) => RpcResponseFrame {
                jsonrpc: JSONRPC_VERSION,
                id,
                result: None,
                error: Some(RpcErrorObject {
                    code: ERR_COMMAND_FAILED,
                    message,
                    data: None,
                }),
            },
        }
    }
}

/// Registers baseline desktop-compatible commands so Electron can boot, probe
/// system capabilities, and verify end-to-end JSON-RPC + event delivery before
/// full service migration completes.
pub fn register_bootstrap_commands(router: &mut DaemonRouter, app_version: &'static str) {
    router.register("daemon_ping", |_params, _events| async move {
        Ok(serde_json::json!({
            "pong": true,
            "protocolVersion": PROTOCOL_VERSION,
            "pid": std::process::id(),
        }))
    });

    router.register("get_app_version", move |_params, _events| async move {
        Ok(Value::String(app_version.to_string()))
    });

    router.register("get_system_info", |_params, _events| async move {
        let home_dir = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(|p| p.to_string_lossy().into_owned());
        Ok(serde_json::json!({
            "platform": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "osVersion": Value::Null,
            "homeDir": home_dir,
        }))
    });

    router.register("check_path_exists", |params, _events| async move {
        let path = params
            .get("request")
            .and_then(|req| req.get("path"))
            .or_else(|| params.get("path"))
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing 'path' parameter".to_string())?;
        Ok(Value::Bool(std::path::Path::new(path).exists()))
    });

    router.register("daemon_emit_test_event", |params, events| async move {
        let event = params
            .get("event")
            .and_then(Value::as_str)
            .unwrap_or("flint://daemon-test")
            .to_string();
        let payload = params.get("payload").cloned().unwrap_or(Value::Null);
        events.emit(event.clone(), payload.clone());
        Ok(serde_json::json!({ "emitted": event }))
    });
}

/// Registers bootstrap commands plus all default local-disk business command
/// packs (`config`, `i18n`, `workspace`, `filesystem`, `git`, `sessions`, `system`)
/// backed by explicit stores.
pub fn register_all_commands_with_stores(
    router: &mut DaemonRouter,
    app_version: &'static str,
    config_store: Arc<config::ConfigStore>,
    workspace_store: Arc<workspace::WorkspaceStore>,
    session_store: Arc<sessions::SessionStore>,
    identity_store: Arc<system::AccountIdentityStore>,
) {
    register_bootstrap_commands(router, app_version);
    config::register_config_commands(router, Arc::clone(&config_store));
    i18n::register_i18n_commands(router, config_store);
    workspace::register_workspace_commands(router, Arc::clone(&workspace_store));
    filesystem::register_filesystem_commands(router);
    git::register_git_commands_with_workspace_store(router, Some(workspace_store));
    sessions::register_session_commands(router, session_store);
    system::register_system_commands(router, identity_store);
}

/// Registers bootstrap commands plus all default local-disk business command
/// packs (`config`, `i18n`, `workspace`, `filesystem`, `git`, `sessions`, `system`),
/// deriving sibling session & identity stores next to `workspace_store`.
pub fn register_default_commands_with_stores(
    router: &mut DaemonRouter,
    app_version: &'static str,
    config_store: Arc<config::ConfigStore>,
    workspace_store: Arc<workspace::WorkspaceStore>,
) {
    let base_dir = workspace_store
        .catalog_path()
        .parent()
        .map(std::path::Path::to_path_buf)
        .unwrap_or_else(config::resolve_flint_data_dir);
    let session_store = Arc::new(sessions::SessionStore::new(base_dir.join("sessions")));
    let identity_store = Arc::new(system::AccountIdentityStore::new(
        base_dir.join("account_identity.json"),
    ));
    register_all_commands_with_stores(
        router,
        app_version,
        config_store,
        workspace_store,
        session_store,
        identity_store,
    );
}

/// Registers bootstrap commands plus all default local-disk business command
/// packs (`config`, `i18n`, `workspace`, `filesystem`, `git`, `sessions`, `system`)
/// resolved from environment / OS defaults.
pub fn register_default_commands(router: &mut DaemonRouter, app_version: &'static str) {
    let config_store = Arc::new(config::ConfigStore::from_env());
    let workspace_store = Arc::new(workspace::WorkspaceStore::from_env());
    let session_store = Arc::new(sessions::SessionStore::from_env());
    let identity_store = Arc::new(system::AccountIdentityStore::from_env());
    register_all_commands_with_stores(
        router,
        app_version,
        config_store,
        workspace_store,
        session_store,
        identity_store,
    );
}

async fn write_json_line<W: AsyncWrite + Unpin>(
    writer: &Arc<Mutex<W>>,
    value: &impl Serialize,
) -> std::io::Result<()> {
    let mut line = serde_json::to_string(value)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
    line.push('\n');
    let mut guard = writer.lock().await;
    guard.write_all(line.as_bytes()).await?;
    guard.flush().await
}

/// Runs the newline-delimited JSON-RPC 2.0 loop over arbitrary async reader/writer
/// streams (stdin/stdout in production, duplex pipes in unit tests).
pub async fn run_ndjson_server<R, W>(
    reader: R,
    writer: W,
    router: Arc<DaemonRouter>,
    events: DaemonEventBus,
) -> std::io::Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let writer = Arc::new(Mutex::new(writer));
    let mut event_rx = events.subscribe();

    // Forward unsolicited host events to the Electron shell without interleaving
    // with request/response frames.
    let event_writer = Arc::clone(&writer);
    let event_task = tokio::spawn(async move {
        loop {
            match event_rx.recv().await {
                Ok(envelope) => {
                    let frame = RpcNotificationFrame {
                        jsonrpc: JSONRPC_VERSION,
                        method: "host/event",
                        params: envelope,
                    };
                    if write_json_line(&event_writer, &frame).await.is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    // Announce daemon readiness immediately so Electron knows the stdio pipe is live.
    let ready_frame = RpcNotificationFrame {
        jsonrpc: JSONRPC_VERSION,
        method: "host/event",
        params: HostEventEnvelope {
            event: "flint://daemon-ready".to_string(),
            payload: serde_json::json!({
                "protocolVersion": PROTOCOL_VERSION,
                "pid": std::process::id(),
                "commands": router.registered_commands(),
            }),
        },
    };
    write_json_line(&writer, &ready_frame).await?;

    let mut lines = reader.lines();
    let mut inflight = Vec::new();

    while let Some(line) = lines.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let request: RpcRequestFrame = match serde_json::from_str(trimmed) {
            Ok(req) => req,
            Err(error) => {
                let err_frame = RpcResponseFrame {
                    jsonrpc: JSONRPC_VERSION,
                    id: String::new(),
                    result: None,
                    error: Some(RpcErrorObject {
                        code: ERR_PARSE,
                        message: format!("Invalid JSON-RPC request frame: {error}"),
                        data: None,
                    }),
                };
                let _ = write_json_line(&writer, &err_frame).await;
                continue;
            }
        };

        if request.jsonrpc != JSONRPC_VERSION {
            let err_frame = RpcResponseFrame {
                jsonrpc: JSONRPC_VERSION,
                id: request.id,
                result: None,
                error: Some(RpcErrorObject {
                    code: ERR_INVALID_REQUEST,
                    message: format!("Unsupported jsonrpc version '{}'", request.jsonrpc),
                    data: None,
                }),
            };
            let _ = write_json_line(&writer, &err_frame).await;
            continue;
        }

        let router = Arc::clone(&router);
        let events = events.clone();
        let response_writer = Arc::clone(&writer);
        inflight.push(tokio::spawn(async move {
            let response = router
                .dispatch_with_id(request.id, &request.method, request.params, events)
                .await;
            let _ = write_json_line(&response_writer, &response).await;
        }));
    }

    for handle in inflight {
        let _ = handle.await;
    }
    // Drop our local bus handle so `event_task` drains every remaining queued
    // event before exiting cleanly on `RecvError::Closed`.
    drop(events);
    let _ = event_task.await;
    Ok(())
}

/// Convenience entrypoint bound to process `stdin` and `stdout`.
pub async fn run_stdio_server(
    router: Arc<DaemonRouter>,
    events: DaemonEventBus,
) -> std::io::Result<()> {
    let stdin = BufReader::new(tokio::io::stdin());
    let stdout = tokio::io::stdout();
    run_ndjson_server(stdin, stdout, router, events).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn ndjson_server_handles_bootstrap_commands_errors_and_events() {
        let mut router = DaemonRouter::new();
        register_bootstrap_commands(&mut router, "1.0.12-test");
        let router = Arc::new(router);
        let events = DaemonEventBus::new(32);

        let (mut client_in, server_in) = tokio::io::duplex(4096);
        let (server_out, client_out) = tokio::io::duplex(4096);

        let server = tokio::spawn(run_ndjson_server(
            BufReader::new(server_in),
            server_out,
            router,
            events,
        ));

        let mut reader = BufReader::new(client_out).lines();

        // First frame must be `flint://daemon-ready`.
        let ready_raw = reader.next_line().await.unwrap().unwrap();
        let ready: Value = serde_json::from_str(&ready_raw).unwrap();
        assert_eq!(ready["method"], "host/event");
        assert_eq!(ready["params"]["event"], "flint://daemon-ready");

        // Send a valid version request + unknown method + test event emitter.
        let reqs = [
            serde_json::json!({ "jsonrpc": "2.0", "id": "1", "method": "get_app_version" }),
            serde_json::json!({ "jsonrpc": "2.0", "id": "2", "method": "no_such_command" }),
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": "3",
                "method": "daemon_emit_test_event",
                "params": { "event": "flint://ping", "payload": { "n": 7 } }
            }),
        ];
        for req in &reqs {
            client_in
                .write_all(format!("{req}\n").as_bytes())
                .await
                .unwrap();
        }
        drop(client_in); // Close stdin to end server loop cleanly after in-flight tasks finish.

        let mut responses = HashMap::new();
        let mut custom_events = Vec::new();
        while let Some(line) = reader.next_line().await.unwrap() {
            let v: Value = serde_json::from_str(&line).unwrap();
            if v.get("method").and_then(Value::as_str) == Some("host/event") {
                custom_events.push(v["params"].clone());
            } else if let Some(id) = v.get("id").and_then(Value::as_str) {
                responses.insert(id.to_string(), v);
            }
        }

        server.await.unwrap().unwrap();

        assert_eq!(responses["1"]["result"], "1.0.12-test");
        assert_eq!(responses["2"]["error"]["code"], ERR_METHOD_NOT_FOUND);
        assert_eq!(responses["3"]["result"]["emitted"], "flint://ping");
        assert!(custom_events
            .iter()
            .any(|e| e["event"] == "flint://ping" && e["payload"]["n"] == 7));
    }

    #[tokio::test]
    async fn ndjson_server_runs_default_business_commands_over_stdio_protocol() {
        let base = std::env::temp_dir().join(format!(
            "flint-daemon-rpc-e2e-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let sample_dir = base.join("sample-workspace");
        std::fs::create_dir_all(&sample_dir).unwrap();
        std::fs::write(sample_dir.join("notes.txt"), "flint-ok").unwrap();

        let config_store = Arc::new(config::ConfigStore::new(base.join("config").join("app.json")));
        let workspace_store = Arc::new(workspace::WorkspaceStore::new(base.join("workspaces.json")));
        let mut router = DaemonRouter::new();
        register_default_commands_with_stores(
            &mut router,
            "1.0.12-test",
            config_store,
            workspace_store,
        );
        let router = Arc::new(router);
        let events = DaemonEventBus::new(64);

        let (mut client_in, server_in) = tokio::io::duplex(16_384);
        let (server_out, client_out) = tokio::io::duplex(16_384);

        let server = tokio::spawn(run_ndjson_server(
            BufReader::new(server_in),
            server_out,
            router,
            events,
        ));

        let mut reader = BufReader::new(client_out).lines();
        let ready_raw = reader.next_line().await.unwrap().unwrap();
        let ready: Value = serde_json::from_str(&ready_raw).unwrap();
        let registered = ready["params"]["payload"]["commands"].as_array().unwrap();
        assert!(registered.iter().any(|c| c == "get_config"));
        assert!(registered.iter().any(|c| c == "i18n_get_config"));
        assert!(registered.iter().any(|c| c == "open_workspace"));
        assert!(registered.iter().any(|c| c == "list_directory_children"));
        assert!(registered.iter().any(|c| c == "write_file_content"));
        assert!(registered.iter().any(|c| c == "search_files_content"));
        assert!(registered.iter().any(|c| c == "git_get_status"));
        assert!(registered.iter().any(|c| c == "create_session"));
        assert!(registered.iter().any(|c| c == "list_persisted_sessions"));
        assert!(registered.iter().any(|c| c == "get_runtime_capabilities"));
        assert!(registered.iter().any(|c| c == "account_status"));
        assert!(
            registered.len() >= 120,
            "expected >=120 registered daemon commands, got {}",
            registered.len()
        );

        let reqs = [
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": "cfg-set",
                "method": "set_config",
                "params": { "request": { "path": "logging.level", "value": "info" } }
            }),
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": "i18n-set",
                "method": "i18n_set_language",
                "params": { "request": { "language": "en-US" } }
            }),
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": "ws-open",
                "method": "open_workspace",
                "params": { "request": { "path": sample_dir.to_string_lossy() } }
            }),
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": "ws-ls",
                "method": "list_directory_children",
                "params": { "request": { "path": sample_dir.to_string_lossy() } }
            }),
        ];
        for req in &reqs {
            client_in
                .write_all(format!("{req}\n").as_bytes())
                .await
                .unwrap();
        }
        drop(client_in);

        let mut responses = HashMap::new();
        let mut emitted = Vec::new();
        while let Some(line) = reader.next_line().await.unwrap() {
            let v: Value = serde_json::from_str(&line).unwrap();
            if v.get("method").and_then(Value::as_str) == Some("host/event") {
                emitted.push(v["params"].clone());
            } else if let Some(id) = v.get("id").and_then(Value::as_str) {
                responses.insert(id.to_string(), v);
            }
        }

        server.await.unwrap().unwrap();

        assert!(responses["cfg-set"]["error"].is_null());
        assert_eq!(responses["i18n-set"]["result"], "Language switched to: en-US");
        assert_eq!(responses["ws-open"]["result"]["name"], "sample-workspace");
        assert_eq!(responses["ws-ls"]["result"][0]["name"], "notes.txt");
        assert!(emitted.iter().any(|e| {
            e["event"] == "config://changed" && e["payload"]["path"] == "logging.level"
        }));

        let _ = std::fs::remove_dir_all(&base);
    }
}

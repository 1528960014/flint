#![recursion_limit = "256"]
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
use tokio::sync::{broadcast, watch, Mutex};
use tokio::task::JoinSet;

pub mod acp_bridge;
pub mod ai_tools;
pub mod chat_ai;
pub mod checkpoint_bridge;
pub mod config;
pub mod extensions;
pub mod filesystem;
pub mod fingerprint_browser_runtime;
pub mod flint_native;
pub mod git;
pub mod i18n;
pub mod infra_ext;
pub mod kernel;
pub mod mcp_orchestration;
mod model_reasoning;
pub mod relay_bridge;
pub mod remote_spark_voice;
pub mod search_bridge;
pub mod sessions;
pub mod skill_market_bridge;
pub mod slipwing_runtime;
pub mod spark_runtime_bridge;
pub mod system;
pub mod terminal;
pub mod workspace;
pub mod worktree_runtime;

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
pub type BoxShutdownFuture = Pin<Box<dyn Future<Output = ()> + Send>>;
pub type ShutdownHook = Arc<dyn Fn(DaemonEventBus) -> BoxShutdownFuture + Send + Sync>;
pub type StartupHook = Arc<dyn Fn(DaemonEventBus) + Send + Sync>;
pub type RouterStartupHook = Arc<dyn Fn(&Arc<DaemonRouter>, DaemonEventBus) + Send + Sync>;

/// Thread-safe snake_case command router mirroring desktop `#[tauri::command]` names.
#[derive(Clone)]
pub struct DaemonRouter {
    handlers: HashMap<String, CommandHandler>,
    startup_hooks: Vec<StartupHook>,
    router_startup_hooks: Vec<RouterStartupHook>,
    shutdown_hooks: Vec<ShutdownHook>,
    shutdown_tx: Arc<watch::Sender<bool>>,
}

impl Default for DaemonRouter {
    fn default() -> Self {
        let (shutdown_tx, _) = watch::channel(false);
        Self {
            handlers: HashMap::new(),
            startup_hooks: Vec::new(),
            router_startup_hooks: Vec::new(),
            shutdown_hooks: Vec::new(),
            shutdown_tx: Arc::new(shutdown_tx),
        }
    }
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

    /// Registers a synchronous initialization hook invoked once when
    /// `run_ndjson_server` begins serving with a live `DaemonEventBus`.
    pub fn on_startup<F>(&mut self, hook: F)
    where
        F: Fn(DaemonEventBus) + Send + Sync + 'static,
    {
        self.startup_hooks.push(Arc::new(hook));
    }

    pub fn on_startup_with_router<F>(&mut self, hook: F)
    where
        F: Fn(&Arc<DaemonRouter>, DaemonEventBus) + Send + Sync + 'static,
    {
        self.router_startup_hooks.push(Arc::new(hook));
    }

    pub fn run_startup_hooks(&self, events: DaemonEventBus) {
        for hook in &self.startup_hooks {
            hook(events.clone());
        }
    }

    pub fn run_startup_hooks_with_router(router: &Arc<Self>, events: DaemonEventBus) {
        router.run_startup_hooks(events.clone());
        for hook in &router.router_startup_hooks {
            hook(router, events.clone());
        }
    }

    /// Registers a cleanup hook invoked when `run_ndjson_server` exits (on stdin EOF
    /// or `daemon_shutdown`).
    pub fn on_shutdown<F, Fut>(&mut self, hook: F)
    where
        F: Fn(DaemonEventBus) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        self.shutdown_hooks
            .push(Arc::new(move |events| Box::pin(hook(events))));
    }

    pub fn request_shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
    }

    pub fn is_shutdown_requested(&self) -> bool {
        *self.shutdown_tx.borrow()
    }

    pub fn subscribe_shutdown(&self) -> watch::Receiver<bool> {
        self.shutdown_tx.subscribe()
    }

    pub async fn run_shutdown_hooks(&self, events: DaemonEventBus) {
        for hook in &self.shutdown_hooks {
            hook(events.clone()).await;
        }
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

    let shutdown_tx = Arc::clone(&router.shutdown_tx);
    router.register("daemon_shutdown", move |_params, events| {
        let shutdown_tx = Arc::clone(&shutdown_tx);
        async move {
            events.emit(
                "flint://daemon-shutdown",
                serde_json::json!({ "reason": "rpc" }),
            );
            let _ = shutdown_tx.send(true);
            Ok(serde_json::json!({ "shuttingDown": true }))
        }
    });
}

/// Registers bootstrap commands plus all default local-disk business command
/// packs (`config`, `i18n`, `workspace`, `filesystem`, `git`, `sessions`,
/// `system`, `terminal`, `extensions`, `flint_native`, `ai_tools`) backed by
/// explicit stores and canonical [`config::FlintStorageRoots`].
#[allow(clippy::too_many_arguments)]
pub fn register_all_commands_with_roots(
    router: &mut DaemonRouter,
    app_version: &'static str,
    roots: config::FlintStorageRoots,
    config_store: Arc<config::ConfigStore>,
    workspace_store: Arc<workspace::WorkspaceStore>,
    session_store: Arc<sessions::SessionStore>,
    identity_store: Arc<system::AccountIdentityStore>,
) {
    let acp_bridge = Arc::new(acp_bridge::DaemonAcpBridge::with_roots(roots.clone()));
    session_store.attach_workspace_store(Arc::clone(&workspace_store));
    session_store.attach_acp_bridge(Arc::clone(&acp_bridge));

    let base_dir = roots.user_root.clone();
    let terminal_manager = Arc::new(terminal::TerminalManager::with_workspace_store(Arc::clone(
        &workspace_store,
    )));
    let extensions_user_home = if roots.product_home_dir == roots.user_root.join("flint-home") {
        Some(roots.user_root.join("home"))
    } else {
        roots
            .product_home_dir
            .parent()
            .map(std::path::Path::to_path_buf)
            .or_else(|| Some(roots.user_root.join("home")))
    };
    let extensions_store = Arc::new(extensions::ExtensionsStore::with_user_home(
        base_dir.clone(),
        extensions_user_home,
        Arc::clone(&config_store),
    ));
    let flint_native_store = Arc::new(flint_native::FlintNativeStore::with_roots(roots.clone()));
    let kernel_manager = Arc::new(kernel::DaemonKernelManager::new(
        base_dir.clone(),
        Arc::clone(&config_store),
        Arc::clone(&workspace_store),
        Arc::clone(&session_store),
    ));
    let ai_tools_store = Arc::new(ai_tools::AiToolsStore::new(
        base_dir.clone(), Arc::clone(&config_store),
    ).with_kernel(Arc::clone(&kernel_manager)));
    let infra_ext_store = Arc::new(infra_ext::InfraExtStore::new(
        base_dir,
        Arc::clone(&config_store),
        Arc::clone(&workspace_store),
        app_version,
    ));
    let remote_spark_voice_store = Arc::new(remote_spark_voice::RemoteSparkVoiceStore::with_roots(
        roots.clone(),
        Arc::clone(&config_store),
    ));
    remote_spark_voice_store.attach_slipwing_runtime_handles(
        Arc::clone(&extensions_store),
        Arc::clone(&acp_bridge),
    );
    let checkpoint_service = Arc::new(
        checkpoint_bridge::DaemonCheckpointService::from_turn_checkpoint_service(
            kernel_manager.checkpoint_service(),
            Arc::clone(&workspace_store),
            Arc::clone(&session_store),
            Arc::clone(&kernel_manager),
        ),
    );
    let mcp_server = Arc::new(mcp_orchestration::DaemonMcpOrchestrationServer::new(
        roots,
        Arc::clone(&flint_native_store),
        Arc::clone(&workspace_store),
        Arc::clone(&session_store),
        Arc::clone(&config_store),
    ));

    openbitfun_core::service::remote_connect::ensure_rustls_crypto_provider();
    kernel_manager.attach_extensions_store(Arc::clone(&extensions_store));
    kernel_manager.attach_acp_bridge(Arc::clone(&acp_bridge));

    register_bootstrap_commands(router, app_version);
    config::register_config_commands(router, Arc::clone(&config_store));
    i18n::register_i18n_commands(router, Arc::clone(&config_store));
    workspace::register_workspace_commands(router, Arc::clone(&workspace_store));
    filesystem::register_filesystem_commands_with_infra_ext(
        router,
        Some(Arc::clone(&infra_ext_store)),
    );
    git::register_git_commands_with_workspace_store(router, Some(Arc::clone(&workspace_store)));
    sessions::register_session_commands_with_kernel(
        router,
        Arc::clone(&session_store),
        Some(Arc::clone(&kernel_manager)),
    );
    system::register_system_commands(router, identity_store);
    terminal::register_terminal_commands(router, Arc::clone(&terminal_manager));
    extensions::register_extension_commands(router, Arc::clone(&extensions_store));
    flint_native::register_flint_native_commands(router, Arc::clone(&flint_native_store));
    ai_tools::register_ai_tools_commands(router, ai_tools_store);
    kernel::register_kernel_commands(router, Arc::clone(&kernel_manager));
    chat_ai::register_chat_ai_commands_with_runtime(
        router,
        config_store,
        Arc::clone(&session_store),
        Some(Arc::clone(&extensions_store)),
        Some(Arc::clone(&kernel_manager)),
    );
    // Register Wave 2 real subsystems AFTER `chat_ai` so they supersede legacy stubs cleanly.
    flint_native::register_unified_worker_commands(router, Arc::clone(&flint_native_store));
    checkpoint_bridge::register_checkpoint_commands(router, Arc::clone(&checkpoint_service));
    mcp_orchestration::register_mcp_orchestration_commands(router, Arc::clone(&mcp_server));
    infra_ext::register_infra_ext_commands(router, Arc::clone(&infra_ext_store));
    remote_spark_voice::register_remote_spark_voice_commands(
        router,
        Arc::clone(&remote_spark_voice_store),
    );
    // Register the real `openbitfun-acp` + `AntigravityAuth` bridge LAST so it
    // supersedes any legacy fallback stubs in `chat_ai`, `extensions`, or `infra_ext`.
    acp_bridge::register_acp_bridge_commands(
        router,
        Arc::clone(&acp_bridge),
        Arc::clone(&workspace_store),
    );

    {
        let flint_native_store = Arc::clone(&flint_native_store);
        let kernel_manager = Arc::clone(&kernel_manager);
        let workspace_store = Arc::clone(&workspace_store);
        let session_store = Arc::clone(&session_store);
        let acp_bridge = Arc::clone(&acp_bridge);
        let mcp_server = Arc::clone(&mcp_server);
        let remote_spark_voice_store = Arc::clone(&remote_spark_voice_store);
        router.on_startup_with_router(move |live_router, events| {
            kernel_manager.attach_event_bus(events.clone());
            acp_bridge.attach_event_bus(events.clone());
            mcp_server.attach_event_bus(events.clone());
            mcp_server.attach_router(live_router);
            mcp_server.start_background();
            {
                let mcp_for_kernel = Arc::clone(&mcp_server);
                let kernel_for_mcp = Arc::clone(&kernel_manager);
                tokio::spawn(async move {
                    let raw_defs = mcp_for_kernel.list_tools(None).await;
                    let defs: Vec<kernel::OrchestrationToolDef> = raw_defs
                        .into_iter()
                        .map(|def| kernel::OrchestrationToolDef {
                            name: def.name,
                            description: def.description,
                            input_schema: def.input_schema,
                            eager: false,
                            concurrency_safe: true,
                        })
                        .collect();
                    let invoker_server = Arc::clone(&mcp_for_kernel);
                    let invoker: kernel::OrchestrationToolInvoker =
                        Arc::new(move |tool_name, args, workspace_root| {
                            let srv = Arc::clone(&invoker_server);
                            Box::pin(async move {
                                srv.call_tool(&tool_name, args, workspace_root.as_deref())
                                    .await
                            })
                        });
                    kernel_for_mcp.attach_orchestration_invoker(defs, invoker);
                });
            }
            flint_native_store.attach_runtime(
                Arc::clone(&kernel_manager),
                Arc::clone(&workspace_store),
                Arc::clone(&session_store),
                Arc::clone(&acp_bridge),
                events.clone(),
            );
            flint_native_store.start_super_agent_supervisor(events.clone());
            flint_native_store.start_background_scheduler(events.clone());
            remote_spark_voice_store.start_with_events(events);
        });
    }

    router.on_shutdown(move |events| {
        let terminal_manager = Arc::clone(&terminal_manager);
        let extensions_store = Arc::clone(&extensions_store);
        let infra_ext_store = Arc::clone(&infra_ext_store);
        let flint_native_store = Arc::clone(&flint_native_store);
        let kernel_manager = Arc::clone(&kernel_manager);
        let acp_bridge = Arc::clone(&acp_bridge);
        let mcp_server = Arc::clone(&mcp_server);
        let remote_spark_voice_store = Arc::clone(&remote_spark_voice_store);
        async move {
            mcp_server.shutdown().await;
            remote_spark_voice_store.shutdown().await;
            acp_bridge.shutdown().await;
            terminal_manager.shutdown_all(&events).await;
            extensions_store.shutdown_all(&events).await;
            infra_ext_store.shutdown_all().await;
            flint_native_store.shutdown_background_scheduler();
            kernel_manager.shutdown_all();
        }
    });
}

/// Registers bootstrap commands plus all default local-disk business command
/// packs (`config`, `i18n`, `workspace`, `filesystem`, `git`, `sessions`,
/// `system`, `terminal`, `extensions`, `flint_native`, `ai_tools`) backed by
/// explicit stores.
#[allow(clippy::too_many_arguments)]
pub fn register_all_commands_with_stores(
    router: &mut DaemonRouter,
    app_version: &'static str,
    config_store: Arc<config::ConfigStore>,
    workspace_store: Arc<workspace::WorkspaceStore>,
    session_store: Arc<sessions::SessionStore>,
    identity_store: Arc<system::AccountIdentityStore>,
) {
    let user_root = workspace_store.storage_roots_user_root();
    let roots = config::FlintStorageRoots::from_user_root(user_root);
    register_all_commands_with_roots(
        router,
        app_version,
        roots,
        config_store,
        workspace_store,
        session_store,
        identity_store,
    );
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
    let user_root = workspace_store.storage_roots_user_root();
    let roots = config::FlintStorageRoots::from_user_root(user_root.clone());
    let session_store = Arc::new(sessions::SessionStore::with_roots(
        roots.clone(),
        Some(Arc::clone(&workspace_store)),
    ));
    let identity_store = Arc::new(system::AccountIdentityStore::new(
        user_root.join("account_identity.json"),
    ));
    register_all_commands_with_roots(
        router,
        app_version,
        roots,
        config_store,
        workspace_store,
        session_store,
        identity_store,
    );
}

/// Registers bootstrap commands plus all default local-disk business command
/// packs (`config`, `i18n`, `workspace`, `filesystem`, `git`, `sessions`, `system`)
/// resolved from environment / OS defaults (aligned 1-to-1 with Tauri Flint's
/// `%APPDATA%/flint`, `%APPDATA%/flint/data`, and `%USERPROFILE%/.flint` roots).
pub fn register_default_commands(router: &mut DaemonRouter, app_version: &'static str) {
    flint_host_paths::register_host_paths_resolver(|| {
        Ok(Arc::new(config::FlintStorageRoots::from_env()))
    });
    let roots = config::FlintStorageRoots::from_env();
    let config_store = Arc::new(config::ConfigStore::from_env());
    let workspace_store = Arc::new(workspace::WorkspaceStore::with_roots(roots.clone()));
    let session_store = Arc::new(sessions::SessionStore::with_roots(
        roots.clone(),
        Some(Arc::clone(&workspace_store)),
    ));
    let identity_store = Arc::new(system::AccountIdentityStore::from_env());
    register_all_commands_with_roots(
        router,
        app_version,
        roots,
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
    let (event_stop_tx, mut event_stop_rx) = tokio::sync::oneshot::channel::<()>();

    // Forward unsolicited host events to the Electron shell without interleaving
    // with request/response frames.
    let event_writer = Arc::clone(&writer);
    let event_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = &mut event_stop_rx => {
                    loop {
                        match event_rx.try_recv() {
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
                            Err(broadcast::error::TryRecvError::Lagged(_)) => continue,
                            Err(broadcast::error::TryRecvError::Empty)
                            | Err(broadcast::error::TryRecvError::Closed) => break,
                        }
                    }
                    break;
                }
                recv = event_rx.recv() => match recv {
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
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        let lag_frame = RpcNotificationFrame {
                            jsonrpc: JSONRPC_VERSION,
                            method: "host/event",
                            params: HostEventEnvelope {
                                event: "flint://event-stream-lagged".to_string(),
                                payload: serde_json::json!({
                                    "droppedCount": skipped,
                                    "reason": "broadcast_lag",
                                }),
                            },
                        };
                        if write_json_line(&event_writer, &lag_frame).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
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
    DaemonRouter::run_startup_hooks_with_router(&router, events.clone());

    let mut lines = reader.lines();
    let mut inflight: JoinSet<()> = JoinSet::new();
    let mut shutdown_rx = router.subscribe_shutdown();

    loop {
        while inflight.try_join_next().is_some() {}

        if *shutdown_rx.borrow_and_update() {
            break;
        }

        let next_line = tokio::select! {
            biased;
            _ = shutdown_rx.wait_for(|&v| v) => {
                break;
            }
            Some(_) = inflight.join_next(), if !inflight.is_empty() => {
                continue;
            }
            line_res = lines.next_line() => line_res?,
        };

        let Some(line) = next_line else {
            break;
        };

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
        inflight.spawn(async move {
            let response = router
                .dispatch_with_id(request.id, &request.method, request.params, events)
                .await;
            let _ = write_json_line(&response_writer, &response).await;
        });
    }

    while inflight.join_next().await.is_some() {}
    router.run_shutdown_hooks(events.clone()).await;
    // Signal `event_task` to flush remaining queued events and exit without
    // hanging if any store still retains a `DaemonEventBus` handle.
    let _ = event_stop_tx.send(());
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
        let _loopback_guard = crate::mcp_orchestration::tests::LOOPBACK_TEST_LOCK
            .lock()
            .await;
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
        assert!(registered.iter().any(|c| c == "terminal_get_shells"));
        assert!(registered.iter().any(|c| c == "terminal_execute"));
        assert!(registered.iter().any(|c| c == "get_skill_configs"));
        assert!(registered.iter().any(|c| c == "get_mcp_servers"));
        assert!(registered.iter().any(|c| c == "list_subagents"));
        assert!(registered.iter().any(|c| c == "memory_workbench_remember"));
        assert!(registered.iter().any(|c| c == "flint_item_create"));
        assert!(registered.iter().any(|c| c == "flint_super_agent_overview"));
        assert!(registered.iter().any(|c| c == "list_cron_jobs"));
        assert!(registered.iter().any(|c| c == "get_model_pools"));
        assert!(registered.iter().any(|c| c == "compute_diff"));
        assert!(registered.iter().any(|c| c == "create_file_snapshot"));
        assert!(registered.iter().any(|c| c == "worktree_list"));
        assert!(registered.iter().any(|c| c == "record_token_usage"));
        assert!(registered.iter().any(|c| c == "flint_kernel_list_presets"));
        assert!(registered.iter().any(|c| c == "flint_kernel_open_session"));
        assert!(registered.iter().any(|c| c == "start_dialog_turn"));
        assert!(registered.iter().any(|c| c == "confirm_tool_execution"));
        assert!(
            registered.len() >= 360,
            "expected >=360 registered daemon commands, got {}",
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

    #[tokio::test]
    async fn ndjson_server_handles_bootstrap_dispatch_malformed_frames_and_1200_request_stress() {
        let temp_dir = std::env::temp_dir().join(format!(
            "flint-daemon-rpc-stress-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&temp_dir);
        std::fs::create_dir_all(&temp_dir).unwrap();
        let existing_file = temp_dir.join("probe.txt");
        std::fs::write(&existing_file, "ok").unwrap();
        let missing_file = temp_dir.join("missing.txt");

        let mut router = DaemonRouter::new();
        register_bootstrap_commands(&mut router, "1.0.12-stress");
        let router = Arc::new(router);
        let events = DaemonEventBus::new(128);

        let (mut client_in, server_in) = tokio::io::duplex(65_536);
        let (server_out, client_out) = tokio::io::duplex(65_536);

        let server = tokio::spawn(run_ndjson_server(
            BufReader::new(server_in),
            server_out,
            router,
            events,
        ));

        let mut reader = BufReader::new(client_out).lines();
        let ready_raw = reader.next_line().await.unwrap().unwrap();
        let ready: Value = serde_json::from_str(&ready_raw).unwrap();
        assert_eq!(ready["params"]["event"], "flint://daemon-ready");

        let existing_path = existing_file.to_string_lossy().into_owned();
        let missing_path = missing_file.to_string_lossy().into_owned();

        let writer_task = tokio::spawn(async move {
            // Malformed JSON frame & invalid jsonrpc version frame.
            client_in.write_all(b"{not-valid-json\n").await.unwrap();
            let bad_ver = serde_json::json!({
                "jsonrpc": "1.0",
                "id": "bad-ver",
                "method": "daemon_ping"
            });
            client_in
                .write_all(format!("{bad_ver}\n").as_bytes())
                .await
                .unwrap();

            // Bootstrap commands: daemon_ping, get_system_info, check_path_exists.
            let bootstrap_reqs = [
                serde_json::json!({ "jsonrpc": "2.0", "id": "ping-0", "method": "daemon_ping" }),
                serde_json::json!({ "jsonrpc": "2.0", "id": "sys-0", "method": "get_system_info" }),
                serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": "exists-1",
                    "method": "check_path_exists",
                    "params": { "request": { "path": existing_path } }
                }),
                serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": "exists-0",
                    "method": "check_path_exists",
                    "params": { "path": missing_path }
                }),
            ];
            for req in &bootstrap_reqs {
                client_in
                    .write_all(format!("{req}\n").as_bytes())
                    .await
                    .unwrap();
            }

            // >1,000 sequential/concurrent requests verifying JoinSet inflight drains cleanly.
            for idx in 0..1_200usize {
                let req = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": format!("stress-{idx}"),
                    "method": "daemon_ping"
                });
                client_in
                    .write_all(format!("{req}\n").as_bytes())
                    .await
                    .unwrap();
            }
            drop(client_in);
        });

        let mut parse_errors = 0usize;
        let mut responses = HashMap::new();
        while let Some(line) = reader.next_line().await.unwrap() {
            let v: Value = serde_json::from_str(&line).unwrap();
            if v.get("method").and_then(Value::as_str) == Some("host/event") {
                continue;
            }
            if v.get("error").and_then(|e| e.get("code")).and_then(Value::as_i64)
                == Some(ERR_PARSE as i64)
            {
                parse_errors += 1;
                continue;
            }
            if let Some(id) = v.get("id").and_then(Value::as_str) {
                responses.insert(id.to_string(), v);
            }
        }

        writer_task.await.unwrap();
        server.await.unwrap().unwrap();

        assert_eq!(parse_errors, 1);
        assert_eq!(responses["bad-ver"]["error"]["code"], ERR_INVALID_REQUEST);
        assert_eq!(responses["ping-0"]["result"]["pong"], true);
        assert_eq!(responses["ping-0"]["result"]["protocolVersion"], PROTOCOL_VERSION);
        assert_eq!(responses["sys-0"]["result"]["platform"], std::env::consts::OS);
        assert_eq!(responses["sys-0"]["result"]["arch"], std::env::consts::ARCH);
        assert_eq!(responses["exists-1"]["result"], true);
        assert_eq!(responses["exists-0"]["result"], false);

        for idx in 0..1_200usize {
            let key = format!("stress-{idx}");
            assert_eq!(responses[&key]["result"]["pong"], true);
        }

        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[tokio::test]
    async fn ndjson_server_runs_shutdown_hooks_on_eof_and_daemon_shutdown_rpc() {
        let shutdown_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let mut router = DaemonRouter::new();
        register_bootstrap_commands(&mut router, "1.0.12-shutdown");
        {
            let calls = Arc::clone(&shutdown_calls);
            router.on_shutdown(move |events| {
                let calls = Arc::clone(&calls);
                async move {
                    calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    events.emit("flint://hook-ran", serde_json::json!({ "ok": true }));
                }
            });
        }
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
        let _ready = reader.next_line().await.unwrap().unwrap();

        // Keep client_in open while invoking `daemon_shutdown` RPC to prove server exits cleanly
        // without waiting for stdin EOF.
        let req = serde_json::json!({
            "jsonrpc": "2.0",
            "id": "sd-1",
            "method": "daemon_shutdown"
        });
        client_in
            .write_all(format!("{req}\n").as_bytes())
            .await
            .unwrap();

        let mut got_response = false;
        let mut got_hook_event = false;
        while let Some(line) = reader.next_line().await.unwrap() {
            let v: Value = serde_json::from_str(&line).unwrap();
            if v.get("id").and_then(Value::as_str) == Some("sd-1") {
                assert_eq!(v["result"]["shuttingDown"], true);
                got_response = true;
            } else if v["params"]["event"] == "flint://hook-ran" {
                got_hook_event = true;
            }
        }

        server.await.unwrap().unwrap();
        assert!(got_response);
        assert!(got_hook_event);
        assert_eq!(shutdown_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    }
}

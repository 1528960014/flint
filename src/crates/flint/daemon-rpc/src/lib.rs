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
use tokio::sync::{broadcast, watch, Mutex, Semaphore};
use tokio::task::JoinSet;

pub mod acp_bridge;
pub mod ai_tools;
pub mod chat_ai;
pub mod checkpoint_bridge;
mod chief_delivery;
pub mod collab_bridge;
pub mod collab_worktree;
pub mod config;
pub mod config_v2;
pub mod extensions;
pub mod filesystem;
pub mod fingerprint_browser_runtime;
pub mod flint_native;
pub mod git;
pub mod i18n;
pub mod infra_ext;
pub mod kernel;
pub mod mcp_orchestration;
mod memory2_maintenance;
pub mod mobile_gateway;
mod model_reasoning;
pub mod relay_bridge;
pub mod remote_spark_voice;
pub mod search_bridge;
pub mod sessions;
pub mod skill_market_bridge;
pub mod slipwing_runtime;
pub mod spark_bus_runtime;
pub mod spark_runtime_bridge;
pub mod system;
pub mod terminal;
pub mod weixin_bridge;
pub mod workspace;
pub mod worktree_runtime;

pub const PROTOCOL_VERSION: u32 = 1;
pub const JSONRPC_VERSION: &str = "2.0";

pub const ERR_PARSE: i32 = -32700;
pub const ERR_INVALID_REQUEST: i32 = -32600;
pub const ERR_METHOD_NOT_FOUND: i32 = -32601;
pub const ERR_COMMAND_FAILED: i32 = -32000;
pub const ERR_SERVER_BUSY: i32 = -32001;
pub const ERR_FRAME_TOO_LARGE: i32 = -32002;

#[derive(Clone, Copy)]
struct RpcLimits {
    frame_bytes: usize,
    requests: usize,
    controls: usize,
}

const STDIO_LIMITS: RpcLimits = RpcLimits {
    frame_bytes: 64 * 1024 * 1024, // Matches MAX_DAEMON_LINE_BYTES in the Electron transport.
    requests: 32,
    controls: 4,
};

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

impl RpcResponseFrame {
    fn error(id: String, code: i32, message: impl Into<String>) -> Self {
        Self {
            jsonrpc: JSONRPC_VERSION,
            id,
            result: None,
            error: Some(RpcErrorObject {
                code,
                message: message.into(),
                data: None,
            }),
        }
    }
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

type BoxReadyFuture = Pin<Box<dyn Future<Output = std::io::Result<()>> + Send>>;
type ReadyHook = Arc<dyn Fn(&Arc<DaemonRouter>, DaemonEventBus) -> BoxReadyFuture + Send + Sync>;

/// Thread-safe snake_case command router mirroring desktop `#[tauri::command]` names.
#[derive(Clone)]
pub struct DaemonRouter {
    handlers: HashMap<String, CommandHandler>,
    startup_hooks: Vec<StartupHook>,
    router_startup_hooks: Vec<RouterStartupHook>,
    before_ready_hooks: Vec<ReadyHook>,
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
            before_ready_hooks: Vec::new(),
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

    // Initialization that the first dispatched turn depends on must be awaited, not detached.
    fn before_ready<F, Fut>(&mut self, hook: F)
    where
        F: Fn(&Arc<DaemonRouter>, DaemonEventBus) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = std::io::Result<()>> + Send + 'static,
    {
        self.before_ready_hooks
            .push(Arc::new(move |router, events| {
                Box::pin(hook(router, events))
            }));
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
        self.shutdown_tx.send_replace(true);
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

    pub async fn dispatch(
        &self,
        method: &str,
        params: Value,
        events: DaemonEventBus,
    ) -> RpcResponseFrame {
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
            .ok_or_else(|| "Missing 'path' parameter".to_string())?
            .to_string();
        let exists = tokio::task::spawn_blocking(move || std::path::Path::new(&path).exists())
            .await
            .map_err(|err| format!("Path existence check task failed: {err}"))?;
        Ok(Value::Bool(exists))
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
            shutdown_tx.send_replace(true);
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
    flint_spark_runtime::initialize_global_spark_manager(Arc::new(
        flint_spark_runtime::SparkManager::new(roots.sparks_dir()),
    ));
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
    let extensions_store = Arc::new(
        extensions::ExtensionsStore::with_user_home(
            base_dir.clone(),
            extensions_user_home,
            Arc::clone(&config_store),
        )
        .with_builtin_skills(true),
    );
    let flint_native_store = Arc::new(flint_native::FlintNativeStore::with_roots(roots.clone()));
    let kernel_manager = Arc::new(kernel::DaemonKernelManager::new(
        base_dir.clone(),
        Arc::clone(&config_store),
        Arc::clone(&workspace_store),
        Arc::clone(&session_store),
    ));
    let ai_tools_store = Arc::new(
        ai_tools::AiToolsStore::new(base_dir.clone(), Arc::clone(&config_store))
            .with_kernel(Arc::clone(&kernel_manager)),
    );
    flint_native_store.attach_workspace_store(Arc::clone(&workspace_store));
    acp_bridge.attach_token_usage_store(Arc::clone(&ai_tools_store));
    flint_native_store.attach_token_usage_store(Arc::clone(&ai_tools_store));
    kernel_manager.attach_token_usage_store(Arc::clone(&ai_tools_store));
    session_store.attach_token_usage_store(Arc::clone(&ai_tools_store));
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
    remote_spark_voice_store
        .attach_slipwing_runtime_handles(Arc::clone(&extensions_store), Arc::clone(&acp_bridge));
    remote_spark_voice_store.attach_bus_stores(
        Arc::clone(&flint_native_store),
        Arc::clone(&workspace_store),
    );
    let checkpoint_service = Arc::new(
        checkpoint_bridge::DaemonCheckpointService::from_turn_checkpoint_service(
            kernel_manager.checkpoint_service(),
            Arc::clone(&workspace_store),
            Arc::clone(&session_store),
            Arc::clone(&kernel_manager),
        ),
    );
    let mobile_gateway_root = roots.user_root.clone();
    let collab_root_parent = roots.user_root.clone();
    let memory_home_dir = roots.memory_home_dir();
    let weixin_bridge = Arc::new(weixin_bridge::DaemonWeixinBridge::with_roots(
        &roots,
        Arc::clone(&workspace_store),
        Arc::clone(&session_store),
    ));
    session_store.attach_weixin_bridge(Arc::downgrade(&weixin_bridge));
    remote_spark_voice_store.attach_weixin_bridge(Arc::clone(&weixin_bridge));
    let mcp_server = Arc::new(mcp_orchestration::DaemonMcpOrchestrationServer::new(
        roots,
        Arc::clone(&flint_native_store),
        Arc::clone(&workspace_store),
        Arc::clone(&session_store),
        Arc::clone(&config_store),
    ));
    mcp_server.attach_weixin_bridge(Arc::clone(&weixin_bridge));
    let mobile_gateway = Arc::new(mobile_gateway::MobileGatewayManager::new(
        mobile_gateway_root,
        app_version,
    ));
    let collab_bridge_res = collab_bridge::CollabBridge::new(&collab_root_parent).map(Arc::new);

    openbitfun_core::service::remote_connect::ensure_rustls_crypto_provider();
    kernel_manager.attach_extensions_store(Arc::clone(&extensions_store));
    kernel_manager.attach_acp_bridge(Arc::clone(&acp_bridge));

    let chat_ai_store = Arc::new(
        chat_ai::ChatAiStore::from_stores(Arc::clone(&config_store), Arc::clone(&session_store))
            .with_memory_home_dir(memory_home_dir),
    );
    chat_ai_store.attach_extensions_store(Arc::clone(&extensions_store));
    chat_ai_store.attach_kernel_manager(Arc::clone(&kernel_manager));
    let settings_secrets = Arc::new(config_v2::SettingsSecretStore::from_config_store(
        Arc::clone(&config_store),
    ));
    settings_secrets.attach_chat_ai_store(Arc::clone(&chat_ai_store));
    mcp_server.attach_settings_secrets(Arc::clone(&settings_secrets));

    register_bootstrap_commands(router, app_version);
    config::register_config_commands_with_secrets(
        router,
        Arc::clone(&config_store),
        settings_secrets,
    );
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
    chat_ai::register_chat_ai_commands_with_store(router, chat_ai_store);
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
    mobile_gateway::register_mobile_gateway_commands(router, Arc::clone(&mobile_gateway));
    weixin_bridge::register_weixin_bridge_commands(router, Arc::clone(&weixin_bridge));
    let collab_bridge = match collab_bridge_res {
        Ok(collab_bridge) => {
            // Phase 2: hand the `acp` engine collab agents the real ACP bridge (weak ref,
            // zero reference cycle) before the invoker is installed by `start_with_kernel`.
            collab_bridge.set_acp_bridge(Arc::downgrade(&acp_bridge));
            collab_bridge::register_collab_commands(router, Arc::clone(&collab_bridge));
            let cb = Arc::clone(&collab_bridge);
            let km = Arc::clone(&kernel_manager);
            let ws = Arc::clone(&workspace_store);
            router.on_startup_with_router(move |_live_router, events| {
                cb.start_with_kernel(&km, Some(Arc::clone(&ws)), None, events);
            });
            Some(collab_bridge)
        }
        Err(err) => {
            log::error!("Collab Room initialization failed (fail-closed): {err}");
            collab_bridge::register_unavailable_collab_commands(router, err);
            None
        }
    };

    {
        let mobile_gateway = Arc::clone(&mobile_gateway);
        router.on_startup_with_router(move |live_router, events| {
            mobile_gateway.start_with_router(live_router, events);
        });
    }

    {
        let weixin_bridge = Arc::clone(&weixin_bridge);
        router.on_startup_with_router(move |live_router, events| {
            let bridge = Arc::clone(&weixin_bridge);
            let live_router = Arc::clone(live_router);
            tokio::spawn(async move {
                bridge.start_if_enabled(&live_router, events).await;
            });
        });
    }

    {
        let flint_native_store = Arc::clone(&flint_native_store);
        let kernel_manager = Arc::clone(&kernel_manager);
        let workspace_store = Arc::clone(&workspace_store);
        let session_store = Arc::clone(&session_store);
        let acp_bridge = Arc::clone(&acp_bridge);
        let mcp_server = Arc::clone(&mcp_server);
        let remote_spark_voice_store = Arc::clone(&remote_spark_voice_store);
        let infra_ext_store = infra_ext_store.clone();
        router.before_ready(move |live_router, events| {
            kernel_manager.attach_event_bus(events.clone());
            acp_bridge.attach_event_bus(events.clone());
            mcp_server.attach_event_bus(events.clone());
            mcp_server.attach_router(live_router);
            remote_spark_voice_store
                .relay_bridge()
                .attach_catalog(Arc::clone(&workspace_store), live_router);
            flint_native_store.attach_runtime(
                Arc::clone(&kernel_manager),
                Arc::clone(&workspace_store),
                Arc::clone(&session_store),
                Arc::clone(&acp_bridge),
                events.clone(),
            );

            flint_native_store.attach_delivery_router(live_router);
            let mcp_server = Arc::clone(&mcp_server);
            let kernel_manager = Arc::clone(&kernel_manager);
            let flint_native_store = Arc::clone(&flint_native_store);
            let remote_spark_voice_store = Arc::clone(&remote_spark_voice_store);
            let infra_ext_store = infra_ext_store.clone();
            async move {
                // A disabled/unavailable loopback listener must not take down local stdio
                // commands. The in-process tool definitions and invoker, however, are needed
                // by the very first native turn (including a resumed background job).
                if let Err(error) = mcp_server.start().await {
                    log::warn!(
                        "Flint Daemon Orchestration MCP loopback server failed to start: {error}"
                    );
                }
                let defs = mcp_server
                    .list_tools(None)
                    .await
                    .into_iter()
                    .map(|def| kernel::OrchestrationToolDef {
                        name: def.name,
                        description: def.description,
                        input_schema: def.input_schema,
                        eager: false,
                        concurrency_safe: true,
                    })
                    .collect();
                let invoker: kernel::OrchestrationToolInvoker =
                    Arc::new(move |tool_name, args, workspace_root, session_id| {
                        let srv = Arc::clone(&mcp_server);
                        Box::pin(async move {
                            srv.call_from_session(
                                &tool_name,
                                args,
                                workspace_root.as_deref(),
                                Some(session_id),
                            )
                            .await
                        })
                    });
                kernel_manager.attach_orchestration_invoker(defs, invoker);
                if !kernel_manager.has_orchestration_invoker() {
                    return Err(std::io::Error::other(
                        "Native orchestration invoker not initialized",
                    ));
                }
                flint_native_store.start_super_agent_supervisor(events.clone());
                flint_native_store.start_background_scheduler(events.clone());
                infra_ext_store.restore_external_listener().await;
                remote_spark_voice_store.start_with_events(events);
                Ok(())
            }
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
        let mobile_gateway = Arc::clone(&mobile_gateway);
        let weixin_bridge = Arc::clone(&weixin_bridge);
        let collab_bridge = collab_bridge.clone();
        let remote_spark_voice_store = Arc::clone(&remote_spark_voice_store);
        async move {
            if let Some(cb) = collab_bridge {
                cb.shutdown().await;
            }
            weixin_bridge.shutdown().await;
            mobile_gateway.shutdown().await;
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
    // Only the interactive Electron host opts in. Explicit-root embedders,
    // NDJSON probes and unit tests must never start a model or touch user memory.
    if !cfg!(test)
        && std::env::var("FLINT_HOST_SHELL").as_deref() == Ok("electron")
        && std::env::args_os().any(|arg| arg == "--memory2-maintenance")
    {
        memory2_maintenance::register(
            router,
            roots.clone(),
            config_store.clone(),
            workspace_store.clone(),
        );
    }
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

enum InputFrame {
    Data(Vec<u8>),
    TooLarge,
}

// fill_buf() lets us discard an oversized tail without ever allocating it.
// Keep partial bytes/discard state across select! cancellation if an unrelated RPC finishes.
struct FrameReader<R> {
    reader: R,
    bytes: Vec<u8>,
    discarding: bool,
    limit: usize,
}

impl<R: AsyncBufRead + Unpin> FrameReader<R> {
    fn new(reader: R, limit: usize) -> Self {
        Self {
            reader,
            bytes: Vec::new(),
            discarding: false,
            limit,
        }
    }

    async fn next(&mut self) -> std::io::Result<Option<InputFrame>> {
        loop {
            let buf = self.reader.fill_buf().await?;
            if buf.is_empty() {
                return Ok((!self.bytes.is_empty())
                    .then(|| InputFrame::Data(std::mem::take(&mut self.bytes))));
            }
            let newline = buf.iter().position(|&b| b == b'\n');
            let n = newline.unwrap_or(buf.len());
            let overflow = !self.discarding && n > self.limit - self.bytes.len();
            if !self.discarding && !overflow {
                self.bytes.extend_from_slice(&buf[..n]);
            }
            self.reader.consume(n + usize::from(newline.is_some()));
            if overflow {
                self.bytes = Vec::new();
                self.discarding = newline.is_none();
                return Ok(Some(InputFrame::TooLarge));
            }
            if newline.is_some() {
                if !self.discarding {
                    return Ok(Some(InputFrame::Data(std::mem::take(&mut self.bytes))));
                }
                self.discarding = false;
            }
        }
    }
}

fn is_control_request(method: &str) -> bool {
    // Includes namespaced commands such as flint_kernel_cancel_turn and terminal_interrupt.
    method
        .split('_')
        .any(|word| matches!(word, "cancel" | "interrupt"))
        || matches!(
            method,
            "flint_worker_stop"
                | "confirm_tool_execution"
                | "report_openbitfun_control_result"
                | "mark_openbitfun_control_surface_unready"
        )
}

async fn serve_requests<R, W>(
    reader: R,
    writer: &Arc<Mutex<W>>,
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
    limits: RpcLimits,
) -> std::io::Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let mut frames = FrameReader::new(reader, limits.frame_bytes);
    let requests = Arc::new(Semaphore::new(limits.requests));
    let controls = Arc::new(Semaphore::new(limits.controls));
    let mut inflight = JoinSet::new();
    let mut shutdown = router.subscribe_shutdown();
    loop {
        while inflight.try_join_next().is_some() {}
        let frame = tokio::select! {
            biased;
            _ = shutdown.wait_for(|&stop| stop) => break,
            Some(_) = inflight.join_next(), if !inflight.is_empty() => continue,
            frame = frames.next() => frame?,
        };
        let line = match frame {
            None => break,
            Some(InputFrame::Data(line)) => line,
            Some(InputFrame::TooLarge) => {
                // An unparsed/truncated request has no trusted id, just as for ERR_PARSE.
                let error = RpcResponseFrame::error(
                    String::new(),
                    ERR_FRAME_TOO_LARGE,
                    format!(
                        "JSON-RPC request frame exceeds {} bytes",
                        limits.frame_bytes
                    ),
                );
                write_json_line(writer, &error).await?;
                continue;
            }
        };
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let request: RpcRequestFrame = match serde_json::from_slice(&line) {
            Ok(request) => request,
            Err(error) => {
                let error = RpcResponseFrame::error(
                    String::new(),
                    ERR_PARSE,
                    format!("Invalid JSON-RPC request frame: {error}"),
                );
                write_json_line(writer, &error).await?;
                continue;
            }
        };
        if request.jsonrpc != JSONRPC_VERSION {
            let error = RpcResponseFrame::error(
                request.id,
                ERR_INVALID_REQUEST,
                format!("Unsupported jsonrpc version '{}'", request.jsonrpc),
            );
            write_json_line(writer, &error).await?;
            continue;
        }

        // These two bootstrap handlers do not wait on other commands. Serve them inline
        // even if both pools are full; in particular flush the shutdown reply before exit.
        if matches!(request.method.as_str(), "daemon_shutdown" | "daemon_ping") {
            let response = router
                .dispatch_with_id(request.id, &request.method, request.params, events.clone())
                .await;
            write_json_line(writer, &response).await?;
            continue;
        }

        let lane = if is_control_request(&request.method) {
            &controls
        } else {
            &requests
        };
        // Don't await a permit on the input loop or spawn a task to wait for one:
        // either would let ordinary work starve a subsequent cancellation command.
        let Ok(permit) = Arc::clone(lane).try_acquire_owned() else {
            let error = RpcResponseFrame::error(
                request.id,
                ERR_SERVER_BUSY,
                "Daemon RPC concurrency limit reached; retry later",
            );
            write_json_line(writer, &error).await?;
            continue;
        };
        let router = Arc::clone(router);
        let events = events.clone();
        let writer = Arc::clone(writer);
        let mut shutdown = shutdown.clone();
        inflight.spawn(async move {
            let _permit = permit;
            // EOF drains normally. Explicit shutdown terminates blocked handlers,
            // but never cuts a response off halfway through a write to the shared pipe.
            let response = tokio::select! {
                biased;
                _ = shutdown.wait_for(|&stop| stop) => {
                    RpcResponseFrame::error(request.id, ERR_COMMAND_FAILED, "Daemon is shutting down")
                }
                response = router.dispatch_with_id(request.id.clone(), &request.method, request.params, events) => response,
            };
            let _ = write_json_line(&writer, &response).await;
        });
    }
    while inflight.join_next().await.is_some() {}
    Ok(())
}

fn lagged_event(dropped: u64) -> HostEventEnvelope {
    HostEventEnvelope {
        event: "flint://event-stream-lagged".to_owned(),
        payload: serde_json::json!({ "droppedCount": dropped, "dropped": dropped, "reason": "broadcast_lag" }),
    }
}

const EVENT_BATCH_MAX_FRAMES: usize = 32;
const EVENT_BATCH_MAX_BYTES: usize = 64 * 1024;

fn append_event_frame(buf: &mut String, envelope: HostEventEnvelope) -> std::io::Result<()> {
    let frame = RpcNotificationFrame {
        jsonrpc: JSONRPC_VERSION,
        method: "host/event",
        params: envelope,
    };
    let line = serde_json::to_string(&frame)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
    buf.push_str(&line);
    buf.push('\n');
    Ok(())
}

async fn write_encoded_chunk<W: AsyncWrite + Unpin>(
    writer: &Arc<Mutex<W>>,
    bytes: &[u8],
) -> std::io::Result<()> {
    if bytes.is_empty() {
        return Ok(());
    }
    let mut guard = writer.lock().await;
    guard.write_all(bytes).await?;
    guard.flush().await
}

async fn forward_events<W: AsyncWrite + Unpin>(
    writer: Arc<Mutex<W>>,
    mut rx: broadcast::Receiver<HostEventEnvelope>,
    mut stop: tokio::sync::oneshot::Receiver<()>,
) {
    let mut draining = false;
    let mut batch = String::with_capacity(4096);
    loop {
        let first = if draining {
            match rx.try_recv() {
                Ok(event) => event,
                Err(broadcast::error::TryRecvError::Lagged(skipped)) => lagged_event(skipped),
                Err(_) => break,
            }
        } else {
            tokio::select! {
                biased;
                _ = &mut stop => { draining = true; continue; }
                event = rx.recv() => match event {
                    Ok(event) => event,
                    Err(broadcast::error::RecvError::Lagged(skipped)) => lagged_event(skipped),
                    Err(broadcast::error::RecvError::Closed) => break,
                },
            }
        };

        batch.clear();
        if append_event_frame(&mut batch, first).is_err() {
            break;
        }
        let mut count = 1usize;
        let mut channel_closed = false;
        // Coalesce immediately-ready burst events into a single stdout write/flush
        // (still NDJSON line-by-line) so high-frequency streaming deltas contend
        // far less with concurrent RPC response writes and yield promptly to RPC replies.
        while count < EVENT_BATCH_MAX_FRAMES && batch.len() < EVENT_BATCH_MAX_BYTES {
            match rx.try_recv() {
                Ok(event) => {
                    if append_event_frame(&mut batch, event).is_err() {
                        return;
                    }
                    count += 1;
                }
                Err(broadcast::error::TryRecvError::Lagged(skipped)) => {
                    if append_event_frame(&mut batch, lagged_event(skipped)).is_err() {
                        return;
                    }
                    count += 1;
                }
                Err(broadcast::error::TryRecvError::Empty) => break,
                Err(broadcast::error::TryRecvError::Closed) => {
                    channel_closed = true;
                    break;
                }
            }
        }

        if write_encoded_chunk(&writer, batch.as_bytes()).await.is_err() {
            break;
        }
        if batch.capacity() > EVENT_BATCH_MAX_BYTES * 2 {
            batch = String::with_capacity(4096);
        }
        if channel_closed {
            break;
        }
    }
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
    // Subscribe before startup so early events are buffered, but forward only
    // after readiness is flushed: ready is the first frame, not a pipe-open signal.
    let event_rx = events.subscribe();
    let mut forwarder = None;
    let result = async {
        DaemonRouter::run_startup_hooks_with_router(&router, events.clone());
        for init in &router.before_ready_hooks {
            init(&router, events.clone()).await?;
        }
        if router.is_shutdown_requested() {
            return Ok(());
        }
        let ready = RpcNotificationFrame {
            jsonrpc: JSONRPC_VERSION,
            method: "host/event",
            params: HostEventEnvelope {
                event: "flint://daemon-ready".to_owned(),
                payload: serde_json::json!({
                    "protocolVersion": PROTOCOL_VERSION,
                    "pid": std::process::id(),
                    "commands": router.registered_commands(),
                    "maxRequestBytes": STDIO_LIMITS.frame_bytes,
                }),
            },
        };
        write_json_line(&writer, &ready).await?;
        let (stop_tx, stop_rx) = tokio::sync::oneshot::channel();
        forwarder = Some((
            stop_tx,
            tokio::spawn(forward_events(Arc::clone(&writer), event_rx, stop_rx)),
        ));
        serve_requests(reader, &writer, &router, &events, STDIO_LIMITS).await
    }
    .await;

    // Also clean up partially started services on initialization or pipe failure.
    router.run_shutdown_hooks(events).await;
    if let Some((stop_tx, task)) = forwarder {
        let _ = stop_tx.send(());
        let _ = task.await;
    }
    result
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

    async fn read_reply(
        reader: &mut tokio::io::Lines<BufReader<tokio::io::DuplexStream>>,
    ) -> Value {
        let line = tokio::time::timeout(std::time::Duration::from_secs(5), reader.next_line())
            .await
            .expect("timed out reading RPC frame")
            .unwrap()
            .expect("expected RPC frame");
        serde_json::from_str(&line).unwrap()
    }

    #[tokio::test]
    async fn ndjson_ready_waits_for_core_hooks_and_precedes_buffered_startup_events() {
        let mut router = DaemonRouter::new();
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        router.on_startup(|events| events.emit("test://startup", Value::Null));
        router.before_ready({
            let entered = Arc::clone(&entered);
            let release = Arc::clone(&release);
            move |_, _| {
                let release = Arc::clone(&release);
                entered.notify_one();
                async move {
                    release.notified().await;
                    Ok(())
                }
            }
        });
        let (writer, client) = tokio::io::duplex(4096);
        let mut reader = BufReader::new(client).lines();
        let task = tokio::spawn(run_ndjson_server(
            tokio::io::empty(),
            writer,
            Arc::new(router),
            DaemonEventBus::new(32),
        ));
        entered.notified().await;
        // Not even a startup event may precede a successful handshake.
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(20), reader.next_line())
                .await
                .is_err()
        );
        release.notify_one();
        assert_eq!(
            read_reply(&mut reader).await["params"]["event"],
            "flint://daemon-ready"
        );
        assert_eq!(
            read_reply(&mut reader).await["params"]["event"],
            "test://startup"
        );
        task.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn ndjson_reports_lag_for_buffered_startup_events_even_during_eof_drain() {
        let mut router = DaemonRouter::new();
        router.on_startup(|events| {
            for n in 0..40 {
                events.emit("test://progress", Value::from(n));
            }
        });
        let (writer, client) = tokio::io::duplex(8192);
        let mut reader = BufReader::new(client).lines();
        let task = tokio::spawn(run_ndjson_server(
            tokio::io::empty(),
            writer,
            Arc::new(router),
            DaemonEventBus::new(32),
        ));
        assert_eq!(
            read_reply(&mut reader).await["params"]["event"],
            "flint://daemon-ready"
        );
        let lag = read_reply(&mut reader).await;
        assert_eq!(lag["params"]["event"], "flint://event-stream-lagged");
        assert_eq!(lag["params"]["payload"]["droppedCount"], 8);
        assert_eq!(lag["params"]["payload"]["dropped"], 8);
        for n in 8..40 {
            assert_eq!(read_reply(&mut reader).await["params"]["payload"], n);
        }
        task.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn ndjson_failed_core_init_never_sends_ready_and_runs_cleanup() {
        let mut router = DaemonRouter::new();
        let cleaned = Arc::new(std::sync::atomic::AtomicBool::new(false));
        router.before_ready(|_, _| async { Err(std::io::Error::other("test init failed")) });
        router.on_shutdown({
            let cleaned = Arc::clone(&cleaned);
            move |_| {
                cleaned.store(true, std::sync::atomic::Ordering::SeqCst);
                async {}
            }
        });
        let (writer, client) = tokio::io::duplex(4096);
        let result = run_ndjson_server(
            tokio::io::empty(),
            writer,
            Arc::new(router),
            DaemonEventBus::new(32),
        )
        .await;
        assert_eq!(result.unwrap_err().to_string(), "test init failed");
        assert!(cleaned.load(std::sync::atomic::Ordering::SeqCst));
        assert!(BufReader::new(client)
            .lines()
            .next_line()
            .await
            .unwrap()
            .is_none());
    }

    fn serve_with_limits(
        router: DaemonRouter,
        frame_bytes: usize,
    ) -> (
        tokio::io::DuplexStream,
        tokio::io::Lines<BufReader<tokio::io::DuplexStream>>,
        tokio::task::JoinHandle<std::io::Result<()>>,
    ) {
        let (input, server_in) = tokio::io::duplex(4096);
        let (server_out, output) = tokio::io::duplex(4096);
        let task = tokio::spawn(async move {
            serve_requests(
                BufReader::with_capacity(11, server_in),
                &Arc::new(Mutex::new(server_out)),
                &Arc::new(router),
                &DaemonEventBus::new(32),
                RpcLimits {
                    frame_bytes,
                    requests: 1,
                    controls: 1,
                },
            )
            .await
        });
        (input, BufReader::new(output).lines(), task)
    }

    #[tokio::test]
    async fn ndjson_rejects_oversize_once_without_waiting_for_newline_and_resyncs() {
        let mut router = DaemonRouter::new();
        register_bootstrap_commands(&mut router, "test");
        let (mut input, mut output, server) = serve_with_limits(router, 128);
        input.write_all(&[b'x'; 129]).await.unwrap();
        let error = read_reply(&mut output).await;
        assert_eq!(error["error"]["code"], ERR_FRAME_TOO_LARGE);
        assert!(error["error"]["message"].as_str().unwrap().contains("128"));

        // Embedded valid JSON is still part of the oversized frame until the first LF.
        let ping = br#"{"jsonrpc":"2.0","id":"p","method":"daemon_ping"}"#;
        input.write_all(ping).await.unwrap();
        input.write_all(b"\n").await.unwrap();
        // A frame exactly at the limit, even without a trailing LF at EOF, is valid.
        input.write_all(ping).await.unwrap();
        input
            .write_all(&vec![b' '; 128 - ping.len()])
            .await
            .unwrap();
        drop(input);
        let ok = read_reply(&mut output).await;
        assert_eq!(ok["id"], "p");
        assert_eq!(ok["result"]["pong"], true);
        assert!(output.next_line().await.unwrap().is_none());
        server.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn ndjson_saturation_reserves_control_capacity_and_shutdown_cancels_blocked_handlers() {
        let mut router = DaemonRouter::new();
        register_bootstrap_commands(&mut router, "test");
        let cancel = Arc::new(tokio::sync::Notify::new());
        router.register("slow", {
            let cancel = Arc::clone(&cancel);
            move |_, _| {
                let cancel = Arc::clone(&cancel);
                async move {
                    cancel.notified().await;
                    Ok(Value::String("cancelled".into()))
                }
            }
        });
        router.register("terminal_interrupt", |_, _| std::future::pending());
        router.register("flint_kernel_cancel_turn", move |_, _| {
            cancel.notify_one();
            async { Ok(Value::Bool(true)) }
        });
        let (mut input, mut output, server) = serve_with_limits(router, 256);
        async fn send(input: &mut tokio::io::DuplexStream, id: &str, method: &str) {
            let request = serde_json::json!({"jsonrpc": "2.0", "id": id, "method": method});
            input
                .write_all(format!("{request}\n").as_bytes())
                .await
                .unwrap();
        }
        send(&mut input, "1", "slow").await;
        send(&mut input, "2", "slow").await;
        let busy = read_reply(&mut output).await;
        assert_eq!(busy["id"], "2");
        assert_eq!(busy["error"]["code"], ERR_SERVER_BUSY);

        send(&mut input, "3", "flint_kernel_cancel_turn").await;
        let mut cancelled = HashMap::new();
        for _ in 0..2 {
            let reply = read_reply(&mut output).await;
            cancelled.insert(reply["id"].as_str().unwrap().to_owned(), reply);
        }
        assert_eq!(cancelled["3"]["result"], true);
        assert_eq!(cancelled["1"]["result"], "cancelled");
        // Cancelling released the ordinary permit; saturate both pools again.
        send(&mut input, "8", "slow").await;
        send(&mut input, "4", "terminal_interrupt").await;
        send(&mut input, "5", "flint_kernel_cancel_turn").await;
        let busy = read_reply(&mut output).await;
        assert_eq!(busy["id"], "5");
        assert_eq!(busy["error"]["code"], ERR_SERVER_BUSY);
        send(&mut input, "6", "daemon_ping").await;
        assert_eq!(read_reply(&mut output).await["result"]["pong"], true);
        send(&mut input, "7", "daemon_shutdown").await;
        let mut replies = HashMap::new();
        for _ in 0..3 {
            let reply = read_reply(&mut output).await;
            replies.insert(reply["id"].as_str().unwrap().to_owned(), reply);
        }
        assert_eq!(replies["7"]["result"]["shuttingDown"], true);
        for id in ["8", "4"] {
            assert_eq!(replies[id]["error"]["code"], ERR_COMMAND_FAILED);
        }
        // Stdin remains open; neither forever-pending handler can hold shutdown hostage.
        tokio::time::timeout(std::time::Duration::from_secs(5), server)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }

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
        let base =
            std::env::temp_dir().join(format!("flint-daemon-rpc-e2e-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let sample_dir = base.join("sample-workspace");
        std::fs::create_dir_all(&sample_dir).unwrap();
        std::fs::write(sample_dir.join("notes.txt"), "flint-ok").unwrap();

        let config_store = Arc::new(config::ConfigStore::new(
            base.join("config").join("app.json"),
        ));
        let workspace_store =
            Arc::new(workspace::WorkspaceStore::new(base.join("workspaces.json")));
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
        assert_eq!(
            responses["i18n-set"]["result"],
            "Language switched to: en-US"
        );
        assert_eq!(responses["ws-open"]["result"]["name"], "sample-workspace");
        assert_eq!(responses["ws-ls"]["result"][0]["name"], "notes.txt");
        assert!(emitted.iter().any(|e| {
            e["event"] == "config://changed" && e["payload"]["path"] == "logging.level"
        }));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn ndjson_server_handles_bootstrap_dispatch_malformed_frames_and_1200_request_stress() {
        let temp_dir =
            std::env::temp_dir().join(format!("flint-daemon-rpc-stress-{}", std::process::id()));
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
            if v.get("error")
                .and_then(|e| e.get("code"))
                .and_then(Value::as_i64)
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
        assert_eq!(
            responses["ping-0"]["result"]["protocolVersion"],
            PROTOCOL_VERSION
        );
        assert_eq!(
            responses["sys-0"]["result"]["platform"],
            std::env::consts::OS
        );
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

    #[tokio::test]
    async fn forward_events_coalesces_burst_notifications_without_losing_order_or_rpc_replies() {
        let mut router = DaemonRouter::new();
        register_bootstrap_commands(&mut router, "1.0.12-batch");
        let router = Arc::new(router);
        let events = DaemonEventBus::new(256);

        let (mut client_in, server_in) = tokio::io::duplex(65_536);
        let (server_out, client_out) = tokio::io::duplex(65_536);

        let server = tokio::spawn(run_ndjson_server(
            BufReader::new(server_in),
            server_out,
            router,
            events.clone(),
        ));

        let mut reader = BufReader::new(client_out).lines();
        let ready = reader.next_line().await.unwrap().unwrap();
        assert!(ready.contains("flint://daemon-ready"));

        // Emit a burst larger than EVENT_BATCH_MAX_FRAMES while interleaving a ping RPC.
        let burst_count = EVENT_BATCH_MAX_FRAMES * 2 + 7;
        for idx in 0..burst_count {
            events.emit("agentic://text-chunk", serde_json::json!({ "seq": idx }));
        }
        let ping = serde_json::json!({
            "jsonrpc": "2.0",
            "id": "ping-during-burst",
            "method": "daemon_ping"
        });
        client_in
            .write_all(format!("{ping}\n").as_bytes())
            .await
            .unwrap();
        drop(client_in);

        let mut seqs = Vec::new();
        let mut saw_ping = false;
        while let Some(line) = reader.next_line().await.unwrap() {
            let v: Value = serde_json::from_str(&line).unwrap();
            if v.get("method").and_then(Value::as_str) == Some("host/event")
                && v["params"]["event"] == "agentic://text-chunk"
            {
                seqs.push(v["params"]["payload"]["seq"].as_u64().unwrap() as usize);
            } else if v.get("id").and_then(Value::as_str) == Some("ping-during-burst") {
                assert_eq!(v["result"]["pong"], true);
                saw_ping = true;
            }
        }

        server.await.unwrap().unwrap();
        assert!(saw_ping);
        assert_eq!(seqs, (0..burst_count).collect::<Vec<_>>());
    }
}

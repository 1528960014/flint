//! Built-in Agent Client Protocol (ACP) server for Flint-Freehand.
//!
//! Runs EITHER:
//! - **In-process** inside Flint Desktop (`openbitfun-acp`) over `tokio::io::duplex` (0ms startup,
//!   zero external binaries, reads Flint's live configured `AIModelConfig`s via `ModelCatalogProvider`)
//! - **Standalone over stdio** via `flint-freehand acp` (for remote SSH workspaces or external IDEs)
//!
//! Supports the full ACP v1 protocol + live mid-turn steering (`_session/steering`):
//! - `initialize` (advertises `load_session`, image/embedded_context prompts, HTTP MCP, `_meta.steering`)
//! - `new_session` / `load_session` / `list_sessions` / `close_session`
//! - `prompt` (streaming text, streaming thinking, `ExecCommand` tool cards with natural-language
//!   descriptions, native `RequestPermissionRequest` Smart/Ask approval, live `UsageUpdate`, slash
//!   commands `/compact`, `/status`, `/context`)
//! - `cancel` (instant HTTP/SSE abort + Windows Job Object / Unix process-group kill)
//! - `set_session_model` (live cross-provider transcript conversion!)
//! - `set_session_config_option` (`thinking`, `permission_policy`, `auto_compaction`, `progress_updates`)

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use agent_client_protocol::schema::{
    AgentCapabilities, AuthenticateRequest, AuthenticateResponse, AvailableCommand,
    AvailableCommandsUpdate, CancelNotification, CloseSessionRequest, CloseSessionResponse,
    ContentBlock, ContentChunk, Cost, EmbeddedResourceResource, Implementation,
    InitializeRequest, InitializeResponse, ListSessionsRequest, ListSessionsResponse,
    LoadSessionRequest, LoadSessionResponse, McpCapabilities, McpServer, ModelInfo,
    NewSessionRequest, NewSessionResponse, PermissionOption, PermissionOptionKind,
    PromptCapabilities, PromptRequest, PromptResponse, ProtocolVersion, RequestPermissionOutcome,
    RequestPermissionRequest, SessionCapabilities, SessionCloseCapabilities, SessionConfigOption,
    SessionConfigOptionCategory, SessionConfigOptionValue, SessionConfigSelectOption, SessionId,
    SessionInfo, SessionListCapabilities, SessionModelState, SessionNotification, SessionUpdate,
    SetSessionConfigOptionRequest, SetSessionConfigOptionResponse, SetSessionModelRequest,
    SetSessionModelResponse, StopReason, ToolCall, ToolCallContent, ToolCallStatus, ToolCallUpdate,
    ToolCallUpdateFields, ToolKind, Usage, UsageUpdate,
};
use agent_client_protocol::{
    Agent, ByteStreams, Client, ConnectTo, ConnectionTo, Error, JsonRpcRequest,
    JsonRpcResponse, Result,
};
use async_trait::async_trait;
use dashmap::DashMap;
use serde_json::{json, Value};
use tokio::sync::Mutex;
use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};

use crate::agent::{
    format_commas, AgentControlHandle, AgentEvent, AgentObserver, ApprovalDecision,
    BashApprovalGate, FreehandAgent, TurnOutcome,
};
use crate::config::{
    BashPermissionPolicy, FreehandConfig, ProviderKind, FREEHAND_VERSION,
};
use crate::mcp_bridge::SessionMcpBridge;
use crate::mcp_cli::{build_mcp_prompt_note, McpServerSpec};
use crate::providers::StreamEvent;
use crate::shell::CommandSafety;
use crate::transcript::input_image_part_from_base64;

const PERMISSION_ALLOW_ONCE: &str = "allow_once";
const PERMISSION_REJECT_ONCE: &str = "reject_once";

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, JsonRpcRequest)]
#[request(method = "_session/steering", response = SteeringResponse)]
#[serde(rename_all = "camelCase")]
struct SteeringRequest {
    session_id: String,
    #[serde(default)]
    prompt: Vec<ContentBlock>,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, JsonRpcResponse)]
#[serde(rename_all = "camelCase")]
struct SteeringResponse {
    outcome: String,
}

/// One selectable model advertised by the host's `ModelCatalogProvider`.
#[derive(Debug, Clone)]
pub struct ModelCatalogEntry {
    pub id: String,
    pub name: String,
    pub provider_label: Option<String>,
    pub description: Option<String>,
    pub context_window: Option<u64>,
    pub supported_reasoning_efforts: Option<Vec<String>>,
}

/// Concrete model connection settings resolved when starting or switching a session's model.
#[derive(Debug, Clone)]
pub struct ResolvedModelConfig {
    pub id: String,
    pub model_name: String,
    pub provider: ProviderKind,
    pub api_base: String,
    pub request_url: Option<String>,
    pub api_key: Option<String>,
    pub custom_headers: HashMap<String, String>,
    pub skip_ssl_verify: bool,
    pub proxy_url: Option<String>,
    pub proxy_username: Option<String>,
    pub proxy_password: Option<String>,
    pub context_window: Option<u64>,
    pub max_output_tokens: Option<u32>,
    pub default_reasoning_effort: Option<String>,
    /// Opaque preset ID and human label from the same catalog used to compile the request.
    pub reasoning_choices: Vec<(String, String)>,
    pub catalog_request: Option<crate::config::CatalogRequestPolicy>,
}

/// Pluggable model catalog injected by Flint Desktop (`ConfigService`) or standalone CLI (`EnvModelCatalog`).
#[async_trait]
pub trait ModelCatalogProvider: Send + Sync + 'static {
    async fn list_models(&self) -> Vec<ModelCatalogEntry>;
    async fn default_model_id(&self) -> Option<String>;
    async fn resolve_model(&self, model_id: &str) -> Option<ResolvedModelConfig>;
}

/// Fallback catalog for standalone `flint-freehand acp` using environment variables.
pub struct EnvModelCatalog {
    pub default_cfg: FreehandConfig,
}

impl Default for EnvModelCatalog {
    fn default() -> Self {
        Self {
            default_cfg: FreehandConfig::default(),
        }
    }
}

#[async_trait]
impl ModelCatalogProvider for EnvModelCatalog {
    async fn list_models(&self) -> Vec<ModelCatalogEntry> {
        vec![ModelCatalogEntry {
            id: self.default_cfg.model.clone(),
            name: self.default_cfg.model.clone(),
            provider_label: Some(self.default_cfg.provider.as_str().to_string()),
            description: Some(format!(
                "{} ({})",
                self.default_cfg.provider.display_name(),
                self.default_cfg.api_base
            )),
            context_window: self.default_cfg.context_window,
            // A standalone endpoint has no host capability catalog.
            supported_reasoning_efforts: None,
        }]
    }

    async fn default_model_id(&self) -> Option<String> {
        Some(self.default_cfg.model.clone())
    }

    async fn resolve_model(&self, model_id: &str) -> Option<ResolvedModelConfig> {
        Some(ResolvedModelConfig {
            id: model_id.to_string(),
            model_name: model_id.to_string(),
            provider: self.default_cfg.provider,
            api_base: self.default_cfg.api_base.clone(),
            request_url: self.default_cfg.request_url.clone(),
            api_key: self.default_cfg.resolve_api_key(),
            custom_headers: self.default_cfg.custom_headers.clone(),
            skip_ssl_verify: self.default_cfg.skip_ssl_verify,
            proxy_url: self.default_cfg.proxy_url.clone(),
            proxy_username: self.default_cfg.proxy_username.clone(),
            proxy_password: self.default_cfg.proxy_password.clone(),
            context_window: self.default_cfg.context_window,
            max_output_tokens: self.default_cfg.max_output_tokens,
            default_reasoning_effort: self.default_cfg.reasoning_effort.clone(),
            reasoning_choices: vec![],
            catalog_request: self.default_cfg.catalog_request.clone(),
        })
    }
}

struct SessionModel {
    id: String,
    choices: Vec<(String, String)>,
}

struct LiveSession {
    session_id: String,
    cwd: PathBuf,
    model: Mutex<SessionModel>,
    agent: Mutex<FreehandAgent>,
    control: AgentControlHandle,
    active_turn: AtomicBool,
    mcp_note: Mutex<Option<String>>,
    _mcp_bridge: Mutex<Option<SessionMcpBridge>>,
    connection: ConnectionTo<Client>,
}

/// ACP server driving `FreehandAgent` sessions.
pub struct FreehandAcpServer {
    sessions_root: PathBuf,
    catalog: Arc<dyn ModelCatalogProvider>,
    sessions: DashMap<String, Arc<LiveSession>>,
}

impl FreehandAcpServer {
    pub fn new(sessions_root: PathBuf, catalog: Arc<dyn ModelCatalogProvider>) -> Self {
        Self {
            sessions_root,
            catalog,
            sessions: DashMap::new(),
        }
    }

    /// Default sessions root inside Flint's user data dir (or `~/.flint/freehand/sessions`).
    pub fn default_sessions_root() -> PathBuf {
        if let Ok(paths) = flint_host_paths::try_resolve_host_paths() {
            return paths.user_data_dir().join("freehand").join("sessions");
        }
        std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir)
            .join(".flint")
            .join("freehand")
            .join("sessions")
    }

    pub async fn serve_stdio(self: Arc<Self>) -> Result<()> {
        let stdin = tokio::io::stdin().compat();
        let stdout = tokio::io::stdout().compat_write();
        self.serve(ByteStreams::new(stdout, stdin)).await
    }

    pub async fn serve(
        self: Arc<Self>,
        transport: impl ConnectTo<Agent> + 'static,
    ) -> Result<()> {
        let srv = self;

        Agent
            .builder()
            .name("flint-freehand")
            .on_receive_request(
                {
                    let srv = srv.clone();
                    async move |request: InitializeRequest, responder, _cx| {
                        responder.respond_with_result(srv.handle_initialize(request).await)
                    }
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                async move |_request: AuthenticateRequest, responder, _cx| {
                    responder.respond_with_result(Ok(AuthenticateResponse::new()))
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                {
                    let srv = srv.clone();
                    async move |request: NewSessionRequest, responder, cx: ConnectionTo<Client>| {
                        let srv = srv.clone();
                        let session_cx = cx.clone();
                        cx.spawn(async move {
                            responder.respond_with_result(
                                srv.handle_new_session(request, session_cx).await,
                            )
                        })?;
                        Ok(())
                    }
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                {
                    let srv = srv.clone();
                    async move |request: LoadSessionRequest, responder, cx: ConnectionTo<Client>| {
                        let srv = srv.clone();
                        let session_cx = cx.clone();
                        cx.spawn(async move {
                            responder.respond_with_result(
                                srv.handle_load_session(request, session_cx).await,
                            )
                        })?;
                        Ok(())
                    }
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                {
                    let srv = srv.clone();
                    async move |request: ListSessionsRequest, responder, cx: ConnectionTo<Client>| {
                        let srv = srv.clone();
                        cx.spawn(async move {
                            responder.respond_with_result(srv.handle_list_sessions(request).await)
                        })?;
                        Ok(())
                    }
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                {
                    let srv = srv.clone();
                    async move |request: PromptRequest, responder, cx: ConnectionTo<Client>| {
                        let srv = srv.clone();
                        cx.spawn(async move {
                            responder.respond_with_result(srv.handle_prompt(request).await)
                        })?;
                        Ok(())
                    }
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_notification(
                {
                    let srv = srv.clone();
                    async move |notification: CancelNotification, cx: ConnectionTo<Client>| {
                        let srv = srv.clone();
                        cx.spawn(async move {
                            let _ = srv.handle_cancel(notification).await;
                            Ok(())
                        })?;
                        Ok(())
                    }
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_request(
                {
                    let srv = srv.clone();
                    async move |request: CloseSessionRequest, responder, cx: ConnectionTo<Client>| {
                        let srv = srv.clone();
                        cx.spawn(async move {
                            responder.respond_with_result(srv.handle_close_session(request).await)
                        })?;
                        Ok(())
                    }
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                {
                    let srv = srv.clone();
                    async move |request: SetSessionModelRequest,
                                responder,
                                cx: ConnectionTo<Client>| {
                        let srv = srv.clone();
                        cx.spawn(async move {
                            responder
                                .respond_with_result(srv.handle_set_session_model(request).await)
                        })?;
                        Ok(())
                    }
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                {
                    let srv = srv.clone();
                    async move |request: SetSessionConfigOptionRequest,
                                responder,
                                cx: ConnectionTo<Client>| {
                        let srv = srv.clone();
                        cx.spawn(async move {
                            responder.respond_with_result(
                                srv.handle_set_session_config_option(request).await,
                            )
                        })?;
                        Ok(())
                    }
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                {
                    let srv = srv.clone();
                    async move |request: SteeringRequest, responder, cx: ConnectionTo<Client>| {
                        let srv = srv.clone();
                        cx.spawn(async move {
                            responder.respond_with_result(srv.handle_steering_request(request).await)
                        })?;
                        Ok(())
                    }
                },
                agent_client_protocol::on_receive_request!(),
            )
            .connect_to(transport)
            .await
    }

    async fn handle_initialize(&self, _req: InitializeRequest) -> Result<InitializeResponse> {
        let meta = json!({
            "steering": { "supported": true },
            "engine": "flint-freehand",
        })
        .as_object()
        .cloned()
        .unwrap_or_default();

        Ok(InitializeResponse::new(ProtocolVersion::V1)
            .agent_capabilities(
                AgentCapabilities::new()
                    .load_session(true)
                    .prompt_capabilities(
                        PromptCapabilities::new().image(true).embedded_context(true),
                    )
                    .mcp_capabilities(McpCapabilities::new().http(true))
                    .session_capabilities(
                        SessionCapabilities::new()
                            .list(SessionListCapabilities::new())
                            .close(SessionCloseCapabilities::new()),
                    ),
            )
            .agent_info(
                Implementation::new("flint-freehand", FREEHAND_VERSION).title("Flint Freehand"),
            )
            .meta(meta))
    }

    async fn handle_new_session(
        &self,
        request: NewSessionRequest,
        connection: ConnectionTo<Client>,
    ) -> Result<NewSessionResponse> {
        let session_id = format!("fh_{}", uuid::Uuid::new_v4().simple());
        let cwd = request.cwd;
        let (live, models, config_options) = self
            .open_or_create_session(&session_id, cwd, request.mcp_servers, connection.clone())
            .await?;

        self.sessions.insert(session_id.clone(), live);
        publish_available_commands(&connection, &session_id);

        Ok(NewSessionResponse::new(SessionId::new(session_id))
            .models(models)
            .config_options(config_options))
    }

    async fn handle_load_session(
        &self,
        request: LoadSessionRequest,
        connection: ConnectionTo<Client>,
    ) -> Result<LoadSessionResponse> {
        let session_id = request.session_id.to_string();
        let cwd = request.cwd;
        let (live, models, config_options) = self
            .open_or_create_session(&session_id, cwd, request.mcp_servers, connection.clone())
            .await?;

        self.sessions.insert(session_id.clone(), live);
        publish_available_commands(&connection, &session_id);

        Ok(LoadSessionResponse::new()
            .models(models)
            .config_options(config_options))
    }

    async fn open_or_create_session(
        &self,
        session_id: &str,
        cwd: PathBuf,
        mcp_servers: Vec<McpServer>,
        connection: ConnectionTo<Client>,
    ) -> Result<(Arc<LiveSession>, SessionModelState, Vec<SessionConfigOption>)> {
        let catalog_entries = self.catalog.list_models().await;
        let default_id = self
            .catalog
            .default_model_id()
            .await
            .or_else(|| catalog_entries.first().map(|m| m.id.clone()))
            .unwrap_or_else(|| "gpt-6-astra".to_string());

        let cfg = FreehandConfig {
            workdir: cwd.clone(),
            progress_updates: true,
            // Interactive Desktop ACP sessions should fail fast with a visible error rather
            // than silently spinning forever on an unreachable endpoint.
            unbounded_connection_retries: false,
            request_max_retries: 2,
            ..Default::default()
        };

        let session_dir = self.sessions_root.join(session_id);
        let restoring = session_dir.join("config.json").is_file();
        let mut agent = FreehandAgent::open(session_dir.clone(), Some(cfg))
            .map_err(|e| Error::internal_error().data(e.to_string()))?;
        // Ensure workdir and interactive retry bounds match ACP mode even on reloaded sessions.
        agent.cfg.workdir = cwd.clone();
        agent.cfg.unbounded_connection_retries = false;
        agent.cfg.request_max_retries = agent.cfg.request_max_retries.min(2);
        // Restore a saved binding even when the user chose a model before the first
        // prompt. Do not reuse another provider's credentials for a duplicate model name.
        let mut binding = None;
        if restoring {
            if let Some(id) = agent.cfg.metadata.get("acp_catalog_model_id") {
                binding = self.catalog.resolve_model(id).await.filter(|r| &r.id == id);
            } else {
                // Migration from configs written before ACP recorded the catalog ID.
                for entry in catalog_entries
                    .iter()
                    .filter(|e| e.id == agent.cfg.model || e.name == agent.cfg.model)
                {
                    if let Some(r) = self.catalog.resolve_model(&entry.id).await {
                        if r.provider == agent.cfg.provider
                            && r.api_base == agent.cfg.api_base
                            && r.request_url == agent.cfg.request_url
                        {
                            binding = Some(r);
                            break;
                        }
                    }
                }
            }
        }
        let saved = binding.as_ref().and(agent.cfg.reasoning_effort.clone());
        let resolved = match binding {
            Some(r) => r,
            None => self.catalog.resolve_model(&default_id).await.ok_or_else(|| {
                Error::invalid_params().data("No enabled Freehand model available")
            })?,
        };
        apply_resolved_model(&mut agent.cfg, &resolved);
        if saved
            .as_ref()
            .is_some_and(|id| resolved.reasoning_choices.iter().any(|(key, _)| key == id))
        {
            agent.cfg.reasoning_effort = saved;
        }
        agent.save_config();

        // Start per-session zero-tax MCP loopback bridge if any MCP servers were provided.
        let mcp_map = convert_acp_mcp_servers(mcp_servers);
        let bridge = SessionMcpBridge::start(&session_dir, mcp_map)
            .await
            .ok()
            .flatten();
        let mcp_note = bridge.as_ref().map(|b| {
            agent.prepend_path_dir(b.bin_dir().to_path_buf());
            agent.set_extra_env(
                crate::mcp_cli::MCP_CONFIG_ENV,
                session_dir
                    .join(".state")
                    .join("mcp_servers.json")
                    .to_string_lossy()
                    .into_owned(),
            );
            build_mcp_prompt_note(b.server_names(), "flint-mcp")
        });

        let observer = Arc::new(AcpEventObserver {
            session_id: session_id.to_string(),
            cwd: cwd.clone(),
            connection: connection.clone(),
        });
        let gate = Arc::new(AcpBashApprovalGate {
            session_id: session_id.to_string(),
            connection: connection.clone(),
        });
        agent.set_observer(observer);
        agent.set_approval_gate(gate);

        let control = agent.control_handle();
        let config_options = build_config_options(&agent.cfg, &resolved.reasoning_choices);
        let models = build_model_state(&resolved.id, &catalog_entries);

        let live = Arc::new(LiveSession {
            session_id: session_id.to_string(),
            cwd,
            model: Mutex::new(SessionModel {
                id: resolved.id,
                choices: resolved.reasoning_choices,
            }),
            agent: Mutex::new(agent),
            control,
            active_turn: AtomicBool::new(false),
            mcp_note: Mutex::new(mcp_note),
            _mcp_bridge: Mutex::new(bridge),
            connection,
        });
        Ok((live, models, config_options))
    }

    async fn handle_list_sessions(
        &self,
        request: ListSessionsRequest,
    ) -> Result<ListSessionsResponse> {
        let filter_cwd = request.cwd;
        let mut sessions = Vec::new();
        for entry in self.sessions.iter() {
            let live = entry.value();
            if let Some(ref want) = filter_cwd {
                if &live.cwd != want {
                    continue;
                }
            }
            sessions.push(SessionInfo::new(
                SessionId::new(live.session_id.clone()),
                live.cwd.clone(),
            ));
        }
        Ok(ListSessionsResponse::new(sessions))
    }

    async fn handle_close_session(
        &self,
        request: CloseSessionRequest,
    ) -> Result<CloseSessionResponse> {
        let sid = request.session_id.to_string();
        if let Some((_, live)) = self.sessions.remove(&sid) {
            live.control.cancel();
        }
        Ok(CloseSessionResponse::new())
    }

    async fn handle_cancel(&self, notification: CancelNotification) -> Result<()> {
        let sid = notification.session_id.to_string();
        if let Some(live) = self.sessions.get(&sid) {
            live.control.cancel();
        }
        Ok(())
    }

    async fn handle_set_session_model(
        &self,
        request: SetSessionModelRequest,
    ) -> Result<SetSessionModelResponse> {
        let sid = request.session_id.to_string();
        let model_id = request.model_id.to_string();
        let live = self
            .sessions
            .get(&sid)
            .ok_or_else(|| Error::resource_not_found(Some(sid.clone())))?
            .clone();

        let resolved = self.catalog.resolve_model(&model_id).await.ok_or_else(|| {
            Error::invalid_params().data(format!("unknown or disabled model '{model_id}'"))
        })?;

        let mut agent = live.agent.lock().await;
        let mut new_cfg = agent.cfg.clone();
        apply_resolved_model(&mut new_cfg, &resolved);
        agent.switch_model(new_cfg);
        let updated_opts = build_config_options(&agent.cfg, &resolved.reasoning_choices);
        *live.model.lock().await = SessionModel {
            id: resolved.id,
            choices: resolved.reasoning_choices,
        };
        send_session_update(
            &live.connection,
            &sid,
            SessionUpdate::ConfigOptionUpdate(
                agent_client_protocol::schema::ConfigOptionUpdate::new(updated_opts),
            ),
        )?;
        Ok(SetSessionModelResponse::new())
    }

    async fn handle_set_session_config_option(
        &self,
        request: SetSessionConfigOptionRequest,
    ) -> Result<SetSessionConfigOptionResponse> {
        let sid = request.session_id.to_string();
        let config_id = request.config_id.to_string();
        let live = self
            .sessions
            .get(&sid)
            .ok_or_else(|| Error::resource_not_found(Some(sid.clone())))?
            .clone();

        let mut agent = live.agent.lock().await;
        let model = live.model.lock().await;
        match config_id.as_str() {
            "thinking" => {
                let val = request
                    .value
                    .as_value_id()
                    .ok_or_else(|| Error::invalid_params().data("thinking requires a string value"))?
                    .to_string();
                if !model.choices.iter().any(|(id, _)| id == &val) {
                    return Err(Error::invalid_params()
                        .data(format!("unsupported thinking effort '{val}' for this model")));
                }
                agent.cfg.reasoning_effort = Some(val);
                agent.save_config();
            }
            "permission_policy" => {
                let val = request
                    .value
                    .as_value_id()
                    .ok_or_else(|| {
                        Error::invalid_params().data("permission_policy requires a string value")
                    })?
                    .to_string();
                let policy = BashPermissionPolicy::parse(&val).ok_or_else(|| {
                    Error::invalid_params()
                        .data(format!("unsupported permission_policy '{val}'"))
                })?;
                agent.cfg.permission_policy = policy;
                agent.save_config();
            }
            "auto_compaction" => {
                let enabled = parse_bool_config_value(&request.value)?;
                agent.cfg.compaction.enabled = enabled;
                agent.save_config();
            }
            "batch_read_files" => {
                agent.cfg.batch_read_files = parse_bool_config_value(&request.value)?;
                agent.save_config();
            }
            "progress_updates" => {
                let enabled = parse_bool_config_value(&request.value)?;
                agent.cfg.progress_updates = enabled;
                agent.save_config();
            }
            other => {
                return Err(Error::invalid_params()
                    .data(format!("unknown config option '{other}'")));
            }
        }

        Ok(SetSessionConfigOptionResponse::new(build_config_options(
            &agent.cfg,
            &model.choices,
        )))
    }

    async fn handle_steering_request(&self, request: SteeringRequest) -> Result<SteeringResponse> {
        let sid = request.session_id.as_str();
        let Some(live) = self.sessions.get(sid).map(|r| r.clone()) else {
            return Err(Error::resource_not_found(Some(sid.to_string())));
        };
        if !live.active_turn.load(Ordering::SeqCst) {
            return Ok(SteeringResponse {
                outcome: "promptRequired".to_string(),
            });
        }
        let (text, images) = extract_prompt_content(request.prompt);
        live.control.queue_message(text, images);
        Ok(SteeringResponse {
            outcome: "injected".to_string(),
        })
    }

    async fn handle_prompt(&self, request: PromptRequest) -> Result<PromptResponse> {
        let sid = request.session_id.to_string();
        let live = self
            .sessions
            .get(&sid)
            .ok_or_else(|| Error::resource_not_found(Some(sid.clone())))?
            .clone();

        let (text, images) = extract_prompt_content(request.prompt);
        if text.trim().is_empty() && images.is_empty() {
            return Err(Error::invalid_params().data("empty prompt"));
        }

        // Fast-path Freehand slash commands (`/compact`, `/status`, `/context`), including
        // when the first turn is wrapped in Flint's `<flint_session_context>` preamble.
        if images.is_empty() {
            if let Some(cmd) = extract_effective_slash_command(&text) {
                if cmd.eq_ignore_ascii_case("/compact") || cmd.starts_with("/compact ") {
                    let mut agent = live.agent.lock().await;
                    let before = agent.meta.clone();
                    let msg = agent
                        .compact_now()
                        .await
                        .map_err(|e| Error::internal_error().data(e.to_string()))?;
                    let _ = send_text_chunk(&live.connection, &sid, &msg);
                    return Ok(metered_response(StopReason::EndTurn, &before, &agent.meta, &agent.cfg.model));
                }
                if cmd.eq_ignore_ascii_case("/status") {
                    let agent = live.agent.lock().await;
                    let proxy_note = match agent.cfg.proxy_url.as_deref() {
                        Some(p) if !p.trim().is_empty() => format!("\n- Proxy: `{p}`"),
                        _ => String::new(),
                    };
                    let report = format!(
                        "Flint Freehand v{FREEHAND_VERSION}\n- Model: `{}` ({})\n- Endpoint: `{}`{proxy_note}\n- Shell: `{}`\n- Transcript: `{}` ({} items)\n- Meter: `{}`",
                        agent.cfg.model,
                        agent.cfg.provider.display_name(),
                        agent.cfg.request_url.as_deref().unwrap_or(&agent.cfg.api_base),
                        agent.shell().label,
                        agent.root.join("transcript.json").display(),
                        agent.items.len(),
                        agent.status_line(),
                    );
                    let _ = send_text_chunk(&live.connection, &sid, &report);
                    return Ok(PromptResponse::new(StopReason::EndTurn));
                }
                if cmd.eq_ignore_ascii_case("/context") {
                    let agent = live.agent.lock().await;
                    let path = agent.root.join("transcript.json");
                    let bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                    let report = format!(
                        "Editable context file: `{}`\n- Items: {}\n- Size: {} bytes\n- Last context tokens: {}\n- Model edits adopted: {}",
                        path.display(),
                        agent.items.len(),
                        format_commas(bytes),
                        format_commas(agent.meta.last_context_tokens),
                        agent.meta.transcript_edits,
                    );
                    let _ = send_text_chunk(&live.connection, &sid, &report);
                    return Ok(PromptResponse::new(StopReason::EndTurn));
                }
            }
        }

        // Refresh latest API key and proxy settings from catalog right before running the turn.
        let mcp_note = live.mcp_note.lock().await.clone();

        live.active_turn.store(true, Ordering::SeqCst);
        let (outcome, before, after, model) = {
            let mut agent = live.agent.lock().await;
            let model_id = live.model.lock().await.id.clone();
            if let Some(resolved) = self.catalog.resolve_model(&model_id).await {
                if resolved.api_key.is_some() {
                    agent.cfg.api_key = resolved.api_key;
                }
                agent.cfg.proxy_url = resolved.proxy_url;
                agent.cfg.proxy_username = resolved.proxy_username;
                agent.cfg.proxy_password = resolved.proxy_password;
            }
            let before = agent.meta.clone();
            let result = agent.submit(&text, images, mcp_note.as_deref()).await;
            (result, before, agent.meta.clone(), agent.cfg.model.clone())
        };
        live.active_turn.store(false, Ordering::SeqCst);

        match outcome {
            Ok(TurnOutcome::Replied(_) | TurnOutcome::Done(_)) => {
                Ok(metered_response(StopReason::EndTurn, &before, &after, &model))
            }
            Ok(TurnOutcome::Cancelled) => Ok(metered_response(StopReason::Cancelled, &before, &after, &model)),
            Ok(TurnOutcome::StoppedMaxTurns(msg)) => {
                let _ = send_text_chunk(&live.connection, &sid, &format!("\n\n[{msg}]"));
                Ok(metered_response(StopReason::MaxTurnRequests, &before, &after, &model))
            }
            Ok(TurnOutcome::StoppedRefusal(msg)) => {
                let _ = send_text_chunk(&live.connection, &sid, &format!("\n\n[Refusal] {msg}"));
                Ok(metered_response(StopReason::Refusal, &before, &after, &model))
            }
            Ok(
                TurnOutcome::StoppedMaxCost(msg)
                | TurnOutcome::ContextFull(msg)
                | TurnOutcome::Error(msg),
            ) => Err(Error::internal_error().data(msg)),
            Err(err) => Err(Error::internal_error().data(err.to_string())),
        }
    }
}

struct AcpEventObserver {
    session_id: String,
    cwd: PathBuf,
    connection: ConnectionTo<Client>,
}

impl AgentObserver for AcpEventObserver {
    fn on_event(&self, event: AgentEvent) {
        match event {
            AgentEvent::Stream(StreamEvent::TextDelta(text)) => {
                let _ = send_text_chunk(&self.connection, &self.session_id, &text);
            }
            AgentEvent::Stream(StreamEvent::ReasoningDelta(text)) => {
                let _ = send_thought_chunk(&self.connection, &self.session_id, &text);
            }
            AgentEvent::ToolStart {
                call_id,
                command,
                description,
                timeout_s,
                output_path,
                ..
            } => {
                let mut raw_input = json!({
                    "command": command,
                    "description": description,
                    "cwd": self.cwd.to_string_lossy(),
                });
                if let Some(t) = timeout_s {
                    raw_input["timeout_s"] = json!(t);
                }
                if let Some(out) = output_path {
                    raw_input["output_path"] = json!(out.to_string_lossy());
                }
                let call = ToolCall::new(call_id, description)
                    .kind(ToolKind::Execute)
                    .status(ToolCallStatus::InProgress)
                    .raw_input(raw_input);
                let _ = send_session_update(
                    &self.connection,
                    &self.session_id,
                    SessionUpdate::ToolCall(call),
                );
            }
            AgentEvent::ToolEnd {
                call_id,
                command,
                description,
                exit_code,
                duration_s,
                result,
                output_path,
                blocked,
                ..
            } => {
                let failed = blocked || exit_code.is_some_and(|c| c != 0);
                let status = if failed {
                    ToolCallStatus::Failed
                } else {
                    ToolCallStatus::Completed
                };
                let mut raw_out = json!({
                    "command": command,
                    "output": result,
                    "duration_s": (duration_s * 100.0).round() / 100.0,
                });
                if let Some(code) = exit_code {
                    raw_out["exit_code"] = json!(code);
                }
                if let Some(out) = output_path {
                    raw_out["output_path"] = json!(out.to_string_lossy());
                }
                let fields = ToolCallUpdateFields::new()
                    .title(description)
                    .kind(ToolKind::Execute)
                    .status(status)
                    .content(vec![ToolCallContent::from(result)])
                    .raw_output(raw_out);
                let _ = send_session_update(
                    &self.connection,
                    &self.session_id,
                    SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(call_id, fields)),
                );
            }
            AgentEvent::UsageUpdated {
                context_tokens,
                context_window,
                total_cost_usd,
                cost_known,
            } => {
                let size = context_window.unwrap_or(200_000).max(1);
                let mut update = UsageUpdate::new(context_tokens, size);
                if cost_known {
                    update = update.cost(Cost::new(total_cost_usd, "USD"));
                }
                let _ = send_session_update(
                    &self.connection,
                    &self.session_id,
                    SessionUpdate::UsageUpdate(update),
                );
            }
            AgentEvent::CompactionStart { tokens_before, .. } => {
                let _ = send_thought_chunk(
                    &self.connection,
                    &self.session_id,
                    &format!(
                        "\n[Flint Freehand] Compacting context ({} tokens)...\n",
                        format_commas(tokens_before)
                    ),
                );
            }
            AgentEvent::CompactionComplete {
                tokens_before,
                tokens_after_est,
                ..
            } => {
                let _ = send_thought_chunk(
                    &self.connection,
                    &self.session_id,
                    &format!(
                        "[Flint Freehand] Context compacted: {} -> ~{} tokens.\n",
                        format_commas(tokens_before),
                        format_commas(tokens_after_est)
                    ),
                );
            }
            AgentEvent::Retry {
                reason,
                status,
                wait_s,
                attempt,
                max_retries,
                ..
            } => {
                let code_prefix = status.map(|s| format!("HTTP {s}: ")).unwrap_or_default();
                let count = match max_retries {
                    Some(max) => format!("{attempt}/{max}"),
                    None => format!("#{attempt}"),
                };
                let _ = send_thought_chunk(
                    &self.connection,
                    &self.session_id,
                    &format!(
                        "\n[Flint Freehand] {code_prefix}{reason}; retrying ({count}) in {wait_s:.1}s...\n"
                    ),
                );
            }
            AgentEvent::CompactionFailed { error } => {
                let _ = send_thought_chunk(
                    &self.connection,
                    &self.session_id,
                    &format!("\n[Flint Freehand] Compaction skipped: {error}\n"),
                );
            }
            AgentEvent::CacheBreak {
                turn,
                prev_cached_tokens,
                curr_cached_tokens,
                drop_tokens,
                reason,
            } => {
                tracing::warn!(
                    session_id = %self.session_id,
                    turn,
                    prev_cached_tokens,
                    curr_cached_tokens,
                    drop_tokens,
                    reason = %reason,
                    "flint-freehand prompt cache break detected"
                );
            }
            _ => {}
        }
    }
}

struct AcpBashApprovalGate {
    session_id: String,
    connection: ConnectionTo<Client>,
}

#[async_trait]
impl BashApprovalGate for AcpBashApprovalGate {
    async fn check_bash(
        &self,
        call_id: &str,
        command: &str,
        description: &str,
        workdir: &Path,
        safety: CommandSafety,
        policy: BashPermissionPolicy,
    ) -> ApprovalDecision {
        match policy {
            BashPermissionPolicy::AutoApprove => return ApprovalDecision::Allow,
            BashPermissionPolicy::Smart if safety == CommandSafety::SafeReadOnly => {
                return ApprovalDecision::Allow;
            }
            _ => {}
        }

        let req = RequestPermissionRequest::new(
            SessionId::new(self.session_id.clone()),
            ToolCallUpdate::new(
                call_id.to_string(),
                ToolCallUpdateFields::new()
                    .title(description.to_string())
                    .kind(ToolKind::Execute)
                    .status(ToolCallStatus::Pending)
                    .raw_input(json!({
                        "command": command,
                        "description": description,
                        "cwd": workdir.to_string_lossy(),
                    }))
                    .content(vec![ToolCallContent::from(format!("$ {command}"))]),
            ),
            vec![
                PermissionOption::new(
                    PERMISSION_ALLOW_ONCE,
                    "Allow once",
                    PermissionOptionKind::AllowOnce,
                ),
                PermissionOption::new(
                    PERMISSION_REJECT_ONCE,
                    "Reject once",
                    PermissionOptionKind::RejectOnce,
                ),
            ],
        );

        match self.connection.send_request(req).block_task().await {
            Ok(resp) => match resp.outcome {
                RequestPermissionOutcome::Selected(sel)
                    if sel.option_id.to_string() == PERMISSION_ALLOW_ONCE =>
                {
                    ApprovalDecision::Allow
                }
                RequestPermissionOutcome::Selected(_) => {
                    ApprovalDecision::Deny("user rejected the command".to_string())
                }
                RequestPermissionOutcome::Cancelled => {
                    ApprovalDecision::Deny("permission request cancelled".to_string())
                }
                _ => ApprovalDecision::Deny("permission denied".to_string()),
            },
            Err(err) => ApprovalDecision::Deny(format!("permission check failed: {err}")),
        }
    }
}

fn apply_resolved_model(cfg: &mut FreehandConfig, resolved: &ResolvedModelConfig) {
    cfg.metadata
        .insert("acp_catalog_model_id".into(), resolved.id.clone());
    cfg.model = resolved.model_name.clone();
    cfg.provider = resolved.provider;
    cfg.api_base = resolved.api_base.clone();
    cfg.request_url = resolved.request_url.clone();
    cfg.api_key = resolved.api_key.clone();
    cfg.custom_headers = resolved.custom_headers.clone();
    cfg.skip_ssl_verify = resolved.skip_ssl_verify;
    cfg.proxy_url = resolved.proxy_url.clone();
    cfg.proxy_username = resolved.proxy_username.clone();
    cfg.proxy_password = resolved.proxy_password.clone();
    cfg.context_window = resolved.context_window;
    cfg.max_output_tokens = resolved.max_output_tokens;
    cfg.catalog_request = resolved.catalog_request.clone();
    cfg.reasoning_effort = resolved
        .default_reasoning_effort
        .clone()
        .or_else(|| resolved.reasoning_choices.first().map(|(id, _)| id.clone()));
}

/// The serialized agent lock brackets the exact operation, including compaction.
fn metered_response(
    stop: StopReason,
    before: &crate::config::SessionMeta,
    after: &crate::config::SessionMeta,
    model: &str,
) -> PromptResponse {
    let response = PromptResponse::new(stop);
    let (Some(input), Some(output), Some(read), Some(write)) = (
        after.input_tokens.checked_sub(before.input_tokens),
        after.output_tokens.checked_sub(before.output_tokens),
        after.cached_tokens.checked_sub(before.cached_tokens),
        after
            .cache_write_tokens
            .checked_sub(before.cache_write_tokens),
    ) else {
        return response;
    };
    if input == 0 && output == 0 {
        return response;
    }
    let mut usage = Usage::new(input.saturating_add(output), input, output);
    usage.cached_read_tokens = (read > 0).then_some(read);
    usage.cached_write_tokens = (write > 0).then_some(write);
    let mut meta = serde_json::Map::new();
    meta.insert(
        "flint.dev/usageModel".into(),
        serde_json::Value::String(model.into()),
    );
    response.usage(usage).meta(meta)
}

fn build_model_state(
    current_model_id: &str,
    entries: &[ModelCatalogEntry],
) -> SessionModelState {
    let mut infos: Vec<ModelInfo> = entries
        .iter()
        .map(|e| {
            let mut info = ModelInfo::new(e.id.clone(), e.name.clone());
            if let Some(ref desc) = e.description {
                info = info.description(desc.clone());
            } else if let Some(ref prov) = e.provider_label {
                info = info.description(format!("{prov}/{}", e.name));
            }
            info
        })
        .collect();
    if infos.is_empty() {
        infos.push(ModelInfo::new(
            current_model_id.to_string(),
            current_model_id.to_string(),
        ));
    }
    SessionModelState::new(current_model_id.to_string(), infos)
}

fn build_config_options(
    cfg: &FreehandConfig,
    choices: &[(String, String)],
) -> Vec<SessionConfigOption> {
    let perm_opts = vec![
        SessionConfigSelectOption::new("smart", "Smart (auto read-only)")
            .description("Auto-approve read-only inspection; ask before mutating commands"),
        SessionConfigSelectOption::new("always_ask", "Always Ask")
            .description("Prompt before every bash command"),
        SessionConfigSelectOption::new("auto_approve", "Auto-Approve")
            .description("Run all bash commands without prompting (pure Freehand mode)"),
    ];

    let mut options = Vec::new();
    if let Some(selected) = cfg
        .reasoning_effort
        .as_ref()
        .filter(|id| choices.iter().any(|(key, _)| key == *id))
    {
        let values: Vec<_> = choices
            .iter()
            .map(|(id, label)| SessionConfigSelectOption::new(id.clone(), label.clone()))
            .collect();
        options.push(
            SessionConfigOption::select("thinking", "Thinking", selected.clone(), values)
                .description("Reasoning preset sent to the model")
                .category(SessionConfigOptionCategory::ThoughtLevel),
        );
    }
    options.extend([
        SessionConfigOption::select(
            "permission_policy",
            "Shell Policy",
            cfg.permission_policy.as_str(),
            perm_opts,
        )
        .description("Safety approval policy for bash commands"),
        SessionConfigOption::boolean(
            "auto_compaction",
            "Auto Compaction",
            cfg.compaction.enabled,
        )
        .description("Off by default: let the model self-manage transcript.json"),
        SessionConfigOption::boolean("batch_read_files", "Batch File Reads", cfg.batch_read_files)
            .description("Opt in to bounded parallel workspace text reads without using the shell"),
        SessionConfigOption::boolean(
            "progress_updates",
            "Progress Updates",
            cfg.progress_updates,
        )
        .description("Remind the model to share brief updates during long tasks"),
    ]);
    options
}

fn parse_bool_config_value(val: &SessionConfigOptionValue) -> Result<bool> {
    if let Some(b) = val.as_bool() {
        return Ok(b);
    }
    if let Some(s) = val.as_value_id() {
        return match s.to_string().trim().to_ascii_lowercase().as_str() {
            "true" | "1" | "on" | "yes" => Ok(true),
            "false" | "0" | "off" | "no" => Ok(false),
            other => Err(Error::invalid_params().data(format!("invalid boolean '{other}'"))),
        };
    }
    Err(Error::invalid_params().data("expected boolean config option value"))
}

fn convert_acp_mcp_servers(servers: Vec<McpServer>) -> HashMap<String, McpServerSpec> {
    let mut map = HashMap::new();
    for srv in servers {
        match srv {
            McpServer::Stdio(s) => {
                let env: HashMap<String, String> = s
                    .env
                    .into_iter()
                    .map(|e| (e.name, e.value))
                    .collect();
                map.insert(
                    s.name,
                    McpServerSpec {
                        command: Some(s.command.to_string_lossy().into_owned()),
                        args: s.args,
                        env,
                        cwd: None,
                        url: None,
                        headers: HashMap::new(),
                    },
                );
            }
            McpServer::Http(h) => {
                let headers: HashMap<String, String> = h
                    .headers
                    .into_iter()
                    .map(|hdr| (hdr.name, hdr.value))
                    .collect();
                map.insert(
                    h.name,
                    McpServerSpec {
                        command: None,
                        args: Vec::new(),
                        env: HashMap::new(),
                        cwd: None,
                        url: Some(h.url),
                        headers,
                    },
                );
            }
            _ => {}
        }
    }
    map
}

fn extract_prompt_content(blocks: Vec<ContentBlock>) -> (String, Vec<Value>) {
    let mut texts = Vec::new();
    let mut images = Vec::new();
    for block in blocks {
        match block {
            ContentBlock::Text(t) => texts.push(t.text),
            ContentBlock::Image(img) => {
                images.push(input_image_part_from_base64(&img.mime_type, &img.data));
            }
            ContentBlock::ResourceLink(link) => {
                texts.push(format!("[Resource: {} ({})]", link.name, link.uri));
            }
            ContentBlock::Resource(res) => match res.resource {
                EmbeddedResourceResource::TextResourceContents(t) => {
                    texts.push(format!("[Resource: {}]\n{}", t.uri, t.text));
                }
                EmbeddedResourceResource::BlobResourceContents(b) => {
                    if let Some(mime) = b.mime_type.as_deref() {
                        if mime.starts_with("image/") {
                            images.push(input_image_part_from_base64(mime, &b.blob));
                            continue;
                        }
                    }
                    texts.push(format!("[Binary resource: {}]", b.uri));
                }
                _ => {}
            },
            _ => {}
        }
    }
    (texts.join("\n"), images)
}

fn send_session_update(
    connection: &ConnectionTo<Client>,
    session_id: &str,
    update: SessionUpdate,
) -> Result<()> {
    connection.send_notification(SessionNotification::new(
        SessionId::new(session_id.to_string()),
        update,
    ))
}

fn send_text_chunk(connection: &ConnectionTo<Client>, session_id: &str, text: &str) -> Result<()> {
    if text.is_empty() {
        return Ok(());
    }
    send_session_update(
        connection,
        session_id,
        SessionUpdate::AgentMessageChunk(ContentChunk::new(ContentBlock::from(text.to_string()))),
    )
}

fn send_thought_chunk(
    connection: &ConnectionTo<Client>,
    session_id: &str,
    text: &str,
) -> Result<()> {
    if text.is_empty() {
        return Ok(());
    }
    send_session_update(
        connection,
        session_id,
        SessionUpdate::AgentThoughtChunk(ContentChunk::new(ContentBlock::from(text.to_string()))),
    )
}

fn extract_effective_slash_command(raw: &str) -> Option<&str> {
    let mut s = raw.trim();
    if s.starts_with("<flint_session_context>") {
        let close_tag = "</flint_session_context>";
        if let Some(idx) = s.find(close_tag) {
            s = s[idx + close_tag.len()..].trim_start();
            // Strip Flint's standard persona-wrapper footer line if present.
            if s.starts_with("Respond directly to the user's message below") {
                if let Some(nl) = s.find('\n') {
                    s = s[nl + 1..].trim();
                } else {
                    s = "";
                }
            }
        }
    }
    let lower = s.to_ascii_lowercase();
    if lower == "/status" || lower == "/context" || lower == "/compact" || lower.starts_with("/compact ")
    {
        Some(s)
    } else {
        None
    }
}

fn publish_available_commands(connection: &ConnectionTo<Client>, session_id: &str) {
    let cmds = vec![
        AvailableCommand::new("compact", "Compact earlier transcript turns into a summary"),
        AvailableCommand::new("status", "Show active model, shell, token meter, and transcript path"),
        AvailableCommand::new("context", "Inspect editable transcript.json size and edit counter"),
    ];
    let _ = send_session_update(
        connection,
        session_id,
        SessionUpdate::AvailableCommandsUpdate(AvailableCommandsUpdate::new(cmds)),
    );
}

#[cfg(test)]
mod tests {
    #[test]
    fn token_usage_freehand_reports_only_the_locked_turn_delta() {
        use crate::config::SessionMeta;
        let before = SessionMeta {
            input_tokens: 5000,
            output_tokens: 200,
            cached_tokens: 3000,
            ..Default::default()
        };
        let after = SessionMeta {
            input_tokens: 5100,
            output_tokens: 207,
            cached_tokens: 3030,
            ..before.clone()
        };
        let receipt = metered_response(StopReason::EndTurn, &before, &after, "m");
        let usage = receipt.usage.unwrap();
        assert_eq!(
            (
                usage.input_tokens,
                usage.output_tokens,
                usage.cached_read_tokens
            ),
            (100, 7, Some(30))
        );
        assert!(metered_response(StopReason::EndTurn, &after, &after, "m")
            .usage
            .is_none());
    }

    use super::*;

    #[test]
    fn extracts_slash_commands_with_or_without_flint_session_context_wrapper() {
        assert_eq!(extract_effective_slash_command("  /status  "), Some("/status"));
        assert_eq!(extract_effective_slash_command("/context"), Some("/context"));
        assert_eq!(extract_effective_slash_command("/compact keep code"), Some("/compact keep code"));
        let wrapped = "<flint_session_context>\n# Persona\n</flint_session_context>\n\nRespond directly to the user's message below using the persona and memory context above. Do not quote or mention the `<flint_session_context>` wrapper itself.\n/status";
        assert_eq!(extract_effective_slash_command(wrapped), Some("/status"));
        let wrapped_normal = "<flint_session_context>\n# Persona\n</flint_session_context>\n\nRespond directly to the user's message below.\nhello world";
        assert_eq!(extract_effective_slash_command(wrapped_normal), None);
    }
}

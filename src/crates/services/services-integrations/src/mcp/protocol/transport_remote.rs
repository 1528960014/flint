//! Remote MCP transport (Streamable HTTP)
//!
//! Uses the official `rmcp` Rust SDK to implement the MCP Streamable HTTP client transport.

use super::types::{
    InitializeResult as OpenBitFunInitializeResult, MCPToolResult, PromptsGetResult,
    PromptsListResult, ResourcesListResult, ResourcesReadResult, ToolsListResult,
};
use crate::mcp::auth::{build_authorization_manager, format_oauth_error, MCPOAuthErrorStage};
use crate::mcp::config::normalize_mcp_authorization_value;
use crate::mcp::protocol::{
    create_mcp_client_info, map_rmcp_initialize_result, map_rmcp_prompt, map_rmcp_prompt_message,
    map_rmcp_resource, map_rmcp_resource_content, map_rmcp_tool, map_rmcp_tool_result,
};
use crate::mcp::{
    diagnose_mcp_error_message, diagnose_mcp_http_auth_error, extract_readable_json_error_detail,
    MCPRuntimeError, MCPRuntimeResult,
};
use futures::StreamExt;
use log::{debug, error, info, warn};
use reqwest::header::{
    HeaderMap, HeaderName, HeaderValue, ACCEPT, CONTENT_TYPE, USER_AGENT, WWW_AUTHENTICATE,
};
use rmcp::model::{
    CallToolRequestParams, ClientInfo, GetPromptRequestParams, JsonObject, LoggingLevel,
    LoggingMessageNotificationParam, PaginatedRequestParams, ReadResourceRequestParams,
    RequestNoParam,
};
use rmcp::service::RunningService;
use rmcp::transport::auth::AuthorizationManager;
use rmcp::transport::common::http_header::{
    EVENT_STREAM_MIME_TYPE, HEADER_LAST_EVENT_ID, HEADER_SESSION_ID, JSON_MIME_TYPE,
};
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use rmcp::transport::streamable_http_client::{
    SseError, StreamableHttpClient, StreamableHttpError, StreamableHttpPostResponse,
};
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::ClientHandler;
use rmcp::RoleClient;
use serde_json::Value;
use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::Arc as StdArc;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;

use sse_stream::{Sse, SseStream};

#[derive(Clone)]
struct OpenBitFunRmcpClientHandler {
    info: ClientInfo,
}

impl ClientHandler for OpenBitFunRmcpClientHandler {
    fn get_info(&self) -> ClientInfo {
        self.info.clone()
    }

    async fn on_logging_message(
        &self,
        params: LoggingMessageNotificationParam,
        _context: rmcp::service::NotificationContext<RoleClient>,
    ) {
        let LoggingMessageNotificationParam {
            level,
            logger,
            data,
        } = params;
        let logger = logger.as_deref();
        match level {
            LoggingLevel::Critical | LoggingLevel::Error => {
                error!(
                    "MCP server log message: level={:?} logger={:?} data={}",
                    level, logger, data
                );
            }
            LoggingLevel::Warning => {
                warn!(
                    "MCP server log message: level={:?} logger={:?} data={}",
                    level, logger, data
                );
            }
            LoggingLevel::Notice | LoggingLevel::Info => {
                info!(
                    "MCP server log message: level={:?} logger={:?} data={}",
                    level, logger, data
                );
            }
            LoggingLevel::Debug => {
                debug!(
                    "MCP server log message: level={:?} logger={:?} data={}",
                    level, logger, data
                );
            }
            // Keep a default arm in case rmcp adds new levels.
            _ => {
                info!(
                    "MCP server log message: level={:?} logger={:?} data={}",
                    level, logger, data
                );
            }
        }
    }
}

enum ClientState {
    Connecting {
        transport: Option<StreamableHttpClientTransport<OpenBitFunStreamableHttpClient>>,
    },
    Ready {
        service: Arc<RunningService<RoleClient, OpenBitFunRmcpClientHandler>>,
    },
}

#[derive(Clone)]
struct OpenBitFunStreamableHttpClient {
    client: reqwest::Client,
    oauth_manager: Option<Arc<Mutex<AuthorizationManager>>>,
}

impl OpenBitFunStreamableHttpClient {
    async fn resolve_auth_token(
        &self,
        auth_token: Option<String>,
    ) -> Result<Option<String>, StreamableHttpError<reqwest::Error>> {
        if auth_token.is_some() {
            return Ok(auth_token);
        }

        let Some(oauth_manager) = &self.oauth_manager else {
            return Ok(None);
        };

        let token = oauth_manager
            .lock()
            .await
            .get_access_token()
            .await
            .map_err(|error| {
                StreamableHttpError::UnexpectedServerResponse(std::borrow::Cow::Owned(
                    format_oauth_error(
                        MCPOAuthErrorStage::TokenExchange,
                        "remote",
                        &error.to_string(),
                    ),
                ))
            })?;
        Ok(Some(token))
    }
}

async fn check_http_auth_or_session_error(
    response: reqwest::Response,
    had_session_id: bool,
) -> Result<reqwest::Response, StreamableHttpError<reqwest::Error>> {
    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED
        || status == reqwest::StatusCode::FORBIDDEN
        || (status == reqwest::StatusCode::NOT_FOUND && had_session_id)
    {
        let www_authenticate = response
            .headers()
            .get(WWW_AUTHENTICATE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let body = response.text().await.ok();
        if let Some(diagnosis) = diagnose_mcp_http_auth_error(
            status.as_u16(),
            www_authenticate.as_deref(),
            had_session_id,
            body.as_deref(),
        ) {
            return Err(StreamableHttpError::UnexpectedServerResponse(
                std::borrow::Cow::Owned(diagnosis.format_message()),
            ));
        }
        return Err(StreamableHttpError::UnexpectedServerResponse(
            std::borrow::Cow::Owned(format!("Remote MCP server returned HTTP {}", status.as_u16())),
        ));
    }

    Ok(response)
}

fn format_remote_mcp_error(operation: &str, error: impl std::fmt::Display) -> MCPRuntimeError {
    let raw = error.to_string();
    // Already formatted with our structured diagnosis hint.
    if raw.contains("Re-authorize via OAuth")
        || raw.contains("Reconnect the server to establish a new MCP session")
        || raw.contains("Sign in with OAuth or provide a valid Bearer token")
        || raw.contains("OAuth token exchange failed")
    {
        if let Some(idx) = raw
            .find("Authorization ")
            .or_else(|| raw.find("MCP session expired"))
            .or_else(|| raw.find("OAuth "))
        {
            return MCPRuntimeError::mcp(format!("{operation}: {}", &raw[idx..]));
        }
        return MCPRuntimeError::mcp(format!("{operation}: {raw}"));
    }

    if let Some(diagnosis) = diagnose_mcp_error_message(&raw) {
        return MCPRuntimeError::mcp(format!("{operation}: {}", diagnosis.format_message()));
    }

    if raw.contains("\"jsonrpc\"") {
        if let Some(detail) = extract_readable_json_error_detail(&raw) {
            return MCPRuntimeError::mcp(format!("{operation}: {detail}"));
        }
    }

    MCPRuntimeError::mcp(format!("{operation}: {raw}"))
}

fn apply_custom_headers(
    mut request_builder: reqwest::RequestBuilder,
    custom_headers: HashMap<HeaderName, HeaderValue>,
) -> reqwest::RequestBuilder {
    for (name, value) in custom_headers {
        request_builder = request_builder.header(name, value);
    }
    request_builder
}

impl StreamableHttpClient for OpenBitFunStreamableHttpClient {
    type Error = reqwest::Error;

    async fn get_stream(
        &self,
        uri: StdArc<str>,
        session_id: StdArc<str>,
        last_event_id: Option<String>,
        auth_token: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<
        futures::stream::BoxStream<'static, Result<Sse, SseError>>,
        StreamableHttpError<Self::Error>,
    > {
        let auth_token = self.resolve_auth_token(auth_token).await?;
        let mut request_builder = self
            .client
            .get(uri.as_ref())
            .header(ACCEPT, [EVENT_STREAM_MIME_TYPE, JSON_MIME_TYPE].join(", "))
            .header(HEADER_SESSION_ID, session_id.as_ref());
        if let Some(last_event_id) = last_event_id {
            request_builder = request_builder.header(HEADER_LAST_EVENT_ID, last_event_id);
        }
        if let Some(auth_header) = auth_token {
            request_builder = request_builder.bearer_auth(auth_header);
        }
        request_builder = apply_custom_headers(request_builder, custom_headers);

        let response = request_builder
            .send()
            .await
            .map_err(StreamableHttpError::Client)?;
        if response.status() == reqwest::StatusCode::METHOD_NOT_ALLOWED {
            return Err(StreamableHttpError::ServerDoesNotSupportSse);
        }
        let response = check_http_auth_or_session_error(response, true).await?;
        let response = response
            .error_for_status()
            .map_err(StreamableHttpError::Client)?;

        match response.headers().get(CONTENT_TYPE) {
            Some(ct) => {
                if !ct.as_bytes().starts_with(EVENT_STREAM_MIME_TYPE.as_bytes())
                    && !ct.as_bytes().starts_with(JSON_MIME_TYPE.as_bytes())
                {
                    return Err(StreamableHttpError::UnexpectedContentType(Some(
                        String::from_utf8_lossy(ct.as_bytes()).to_string(),
                    )));
                }
            }
            None => {
                return Err(StreamableHttpError::UnexpectedContentType(None));
            }
        }

        let event_stream = SseStream::from_bytes_stream(response.bytes_stream()).boxed();
        Ok(event_stream)
    }

    async fn delete_session(
        &self,
        uri: StdArc<str>,
        session: StdArc<str>,
        auth_token: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<(), StreamableHttpError<Self::Error>> {
        let auth_token = self.resolve_auth_token(auth_token).await?;
        let mut request_builder = self.client.delete(uri.as_ref());
        if let Some(auth_header) = auth_token {
            request_builder = request_builder.bearer_auth(auth_header);
        }
        request_builder = apply_custom_headers(request_builder, custom_headers);
        let response = request_builder
            .header(HEADER_SESSION_ID, session.as_ref())
            .send()
            .await
            .map_err(StreamableHttpError::Client)?;

        if response.status() == reqwest::StatusCode::METHOD_NOT_ALLOWED {
            return Ok(());
        }
        let _ = response
            .error_for_status()
            .map_err(StreamableHttpError::Client)?;
        Ok(())
    }

    async fn post_message(
        &self,
        uri: StdArc<str>,
        message: rmcp::model::ClientJsonRpcMessage,
        session_id: Option<StdArc<str>>,
        auth_token: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<StreamableHttpPostResponse, StreamableHttpError<Self::Error>> {
        let auth_token = self.resolve_auth_token(auth_token).await?;
        let mut request = self
            .client
            .post(uri.as_ref())
            .header(ACCEPT, [EVENT_STREAM_MIME_TYPE, JSON_MIME_TYPE].join(", "));
        if let Some(auth_header) = auth_token {
            request = request.bearer_auth(auth_header);
        }
        let had_session_id = session_id.is_some();
        if let Some(session_id) = session_id {
            request = request.header(HEADER_SESSION_ID, session_id.as_ref());
        }
        request = apply_custom_headers(request, custom_headers);

        let response = request
            .json(&message)
            .send()
            .await
            .map_err(StreamableHttpError::Client)?;

        let response = check_http_auth_or_session_error(response, had_session_id).await?;

        let status = response.status();
        let response = response
            .error_for_status()
            .map_err(StreamableHttpError::Client)?;

        if matches!(
            status,
            reqwest::StatusCode::ACCEPTED | reqwest::StatusCode::NO_CONTENT
        ) {
            return Ok(StreamableHttpPostResponse::Accepted);
        }

        let session_id = response
            .headers()
            .get(HEADER_SESSION_ID)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());

        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|ct| ct.to_str().ok())
            .map(|s| s.to_string());

        match content_type.as_deref() {
            Some(ct) if ct.as_bytes().starts_with(EVENT_STREAM_MIME_TYPE.as_bytes()) => {
                let event_stream = SseStream::from_bytes_stream(response.bytes_stream()).boxed();
                Ok(StreamableHttpPostResponse::Sse(event_stream, session_id))
            }
            Some(ct) if ct.as_bytes().starts_with(JSON_MIME_TYPE.as_bytes()) => {
                let message: rmcp::model::ServerJsonRpcMessage =
                    response.json().await.map_err(StreamableHttpError::Client)?;
                Ok(StreamableHttpPostResponse::Json(message, session_id))
            }
            _ => {
                // Compatibility: some servers return 200 with an empty body but omit Content-Type.
                // Treat this as Accepted for notifications (e.g. notifications/initialized).
                let bytes = response
                    .bytes()
                    .await
                    .map_err(StreamableHttpError::Client)?;
                let trimmed = bytes
                    .iter()
                    .copied()
                    .skip_while(|b| b.is_ascii_whitespace())
                    .collect::<Vec<_>>();

                if status.is_success() && trimmed.is_empty() {
                    return Ok(StreamableHttpPostResponse::Accepted);
                }

                if let Ok(message) =
                    serde_json::from_slice::<rmcp::model::ServerJsonRpcMessage>(&bytes)
                {
                    return Ok(StreamableHttpPostResponse::Json(message, session_id));
                }

                Err(StreamableHttpError::UnexpectedContentType(content_type))
            }
        }
    }
}

/// Remote MCP transport backed by Streamable HTTP.
pub struct RemoteMCPTransport {
    url: String,
    default_headers: HeaderMap,
    oauth_manager: Option<Arc<Mutex<AuthorizationManager>>>,
    request_timeout: Option<Duration>,
    state: Mutex<ClientState>,
}

impl RemoteMCPTransport {
    fn build_default_headers(headers: &HashMap<String, String>) -> HeaderMap {
        let mut header_map = HeaderMap::new();

        for (name, value) in headers {
            let Ok(header_name) = HeaderName::from_str(name) else {
                warn!(
                    "Invalid HTTP header name in MCP config (skipping): {}",
                    name
                );
                continue;
            };

            let header_value_str = if header_name == reqwest::header::AUTHORIZATION {
                match normalize_mcp_authorization_value(value) {
                    Some(v) => v,
                    None => continue,
                }
            } else {
                value.trim().to_string()
            };

            let Ok(header_value) = HeaderValue::from_str(&header_value_str) else {
                warn!(
                    "Invalid HTTP header value in MCP config (skipping): header={}",
                    name
                );
                continue;
            };

            header_map.insert(header_name, header_value);
        }

        if !header_map.contains_key(USER_AGENT) {
            header_map.insert(
                USER_AGENT,
                HeaderValue::from_static("OpenBitFun-MCP-Client/1.0"),
            );
        }

        header_map
    }

    /// Creates a new streamable HTTP remote transport instance.
    pub async fn new(
        data_dir: impl Into<PathBuf>,
        server_id: &str,
        url: String,
        headers: HashMap<String, String>,
        request_timeout: Option<Duration>,
        oauth_enabled: bool,
    ) -> MCPRuntimeResult<Self> {
        let default_headers = Self::build_default_headers(&headers);
        let oauth_manager = if oauth_enabled
            && !default_headers.contains_key(reqwest::header::AUTHORIZATION)
        {
            let (manager, initialized) =
                build_authorization_manager(data_dir, server_id, &url).await?;
            if initialized {
                Some(Arc::new(Mutex::new(manager)))
            } else {
                info!(
                    "Remote MCP OAuth configured but credentials are not authorized yet: server_id={}",
                    server_id
                );
                None
            }
        } else {
            None
        };

        let http_client = crate::reqwest_client_builder()
            .connect_timeout(Duration::from_secs(10))
            .danger_accept_invalid_certs(false)
            .tls_backend_rustls()
            .default_headers(default_headers.clone())
            .build()
            .unwrap_or_else(|e| {
                warn!("Failed to create HTTP client, using default config: {}", e);
                crate::reqwest_client()
            });

        let transport = StreamableHttpClientTransport::with_client(
            OpenBitFunStreamableHttpClient {
                client: http_client,
                oauth_manager: oauth_manager.clone(),
            },
            StreamableHttpClientTransportConfig::with_uri(url.clone()),
        );

        Ok(Self {
            url,
            default_headers,
            oauth_manager,
            request_timeout,
            state: Mutex::new(ClientState::Connecting {
                transport: Some(transport),
            }),
        })
    }

    async fn await_with_optional_timeout<F, T>(
        timeout: Option<Duration>,
        future: F,
        timeout_message: impl Into<String>,
    ) -> MCPRuntimeResult<T>
    where
        F: Future<Output = T>,
    {
        if let Some(timeout) = timeout {
            tokio::time::timeout(timeout, future)
                .await
                .map_err(|_| MCPRuntimeError::timeout(timeout_message.into()))
        } else {
            Ok(future.await)
        }
    }

    /// Returns the auth token header value (if present).
    pub async fn get_auth_token(&self) -> Option<String> {
        if let Some(value) = self
            .default_headers
            .get(reqwest::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string())
        {
            return Some(value);
        }

        let oauth_manager = self.oauth_manager.as_ref()?;
        oauth_manager
            .lock()
            .await
            .get_access_token()
            .await
            .ok()
            .map(|token| format!("Bearer {}", token))
    }

    async fn service(
        &self,
    ) -> MCPRuntimeResult<Arc<RunningService<RoleClient, OpenBitFunRmcpClientHandler>>> {
        let guard = self.state.lock().await;
        match &*guard {
            ClientState::Ready { service } => Ok(Arc::clone(service)),
            ClientState::Connecting { .. } => Err(MCPRuntimeError::mcp(
                "Remote MCP client not initialized".to_string(),
            )),
        }
    }

    /// Initializes the remote connection (Streamable HTTP handshake).
    pub async fn initialize(
        &self,
        client_name: &str,
        client_version: &str,
    ) -> MCPRuntimeResult<OpenBitFunInitializeResult> {
        let mut guard = self.state.lock().await;
        match &mut *guard {
            ClientState::Ready { service } => {
                let info = service.peer().peer_info().ok_or_else(|| {
                    MCPRuntimeError::mcp("Handshake succeeded but server info missing".to_string())
                })?;
                Ok(map_rmcp_initialize_result(&info))
            }
            ClientState::Connecting { transport } => {
                let Some(transport) = transport.take() else {
                    return Err(MCPRuntimeError::mcp(
                        "Remote MCP client already initializing".to_string(),
                    ));
                };

                let handler = OpenBitFunRmcpClientHandler {
                    info: create_mcp_client_info(client_name, client_version),
                };

                drop(guard);

                let transport_fut = rmcp::serve_client(handler.clone(), transport);
                let service = Self::await_with_optional_timeout(
                    self.request_timeout,
                    transport_fut,
                    format!("Timed out handshaking with MCP server: {}", self.url),
                )
                .await?
                .map_err(|e| format_remote_mcp_error("Handshake failed", e))?;

                let service = Arc::new(service);
                let info = service.peer().peer_info().ok_or_else(|| {
                    MCPRuntimeError::mcp("Handshake succeeded but server info missing".to_string())
                })?;

                let mut guard = self.state.lock().await;
                *guard = ClientState::Ready {
                    service: Arc::clone(&service),
                };

                Ok(map_rmcp_initialize_result(&info))
            }
        }
    }

    /// Sends `ping` (heartbeat check).
    pub async fn ping(&self) -> MCPRuntimeResult<()> {
        let service = self.service().await?;
        let fut = service.send_request(rmcp::model::ClientRequest::PingRequest(
            RequestNoParam::default(),
        ));
        let result = Self::await_with_optional_timeout(
            self.request_timeout,
            fut,
            "MCP ping timeout".to_string(),
        )
        .await?;

        let result = match result {
            // Some reachable HTTP servers (including Huawei Developer Knowledge)
            // omit ping. Verify a supported read-only operation instead of
            // putting an otherwise usable connection into a reconnect loop.
            Err(rmcp::service::ServiceError::McpError(error))
                if error.code == rmcp::model::ErrorCode::METHOD_NOT_FOUND
                    && service
                        .peer()
                        .peer_info()
                        .is_some_and(|info| info.capabilities.tools.is_some()) =>
            {
                debug!("MCP server does not implement ping; checking tools/list");
                self.list_tools(None).await.map_err(|error| {
                    MCPRuntimeError::mcp(format!("MCP health check tools/list failed: {}", error))
                })?;
                return Ok(());
            }
            other => other.map_err(|error| format_remote_mcp_error("MCP ping failed", error))?,
        };

        match result {
            rmcp::model::ServerResult::EmptyResult(_) => Ok(()),
            other => Err(MCPRuntimeError::mcp(format!(
                "Unexpected ping response: {:?}",
                other
            ))),
        }
    }

    pub async fn list_resources(
        &self,
        cursor: Option<String>,
    ) -> MCPRuntimeResult<ResourcesListResult> {
        let service = self.service().await?;
        let fut = service
            .peer()
            .list_resources(Some(PaginatedRequestParams::default().with_cursor(cursor)));
        let result = Self::await_with_optional_timeout(
            self.request_timeout,
            fut,
            "MCP resources/list timeout".to_string(),
        )
        .await?
        .map_err(|e| format_remote_mcp_error("MCP resources/list failed", e))?;
        Ok(ResourcesListResult {
            resources: result
                .resources
                .into_iter()
                .map(map_rmcp_resource)
                .collect(),
            next_cursor: result.next_cursor,
        })
    }

    pub async fn read_resource(&self, uri: &str) -> MCPRuntimeResult<ResourcesReadResult> {
        let service = self.service().await?;
        let fut = service
            .peer()
            .read_resource(ReadResourceRequestParams::new(uri.to_string()));
        let result = Self::await_with_optional_timeout(
            self.request_timeout,
            fut,
            "MCP resources/read timeout".to_string(),
        )
        .await?
        .map_err(|e| format_remote_mcp_error("MCP resources/read failed", e))?;
        Ok(ResourcesReadResult {
            contents: result
                .contents
                .into_iter()
                .map(map_rmcp_resource_content)
                .collect(),
        })
    }

    pub async fn list_prompts(
        &self,
        cursor: Option<String>,
    ) -> MCPRuntimeResult<PromptsListResult> {
        let service = self.service().await?;
        let fut = service
            .peer()
            .list_prompts(Some(PaginatedRequestParams::default().with_cursor(cursor)));
        let result = Self::await_with_optional_timeout(
            self.request_timeout,
            fut,
            "MCP prompts/list timeout".to_string(),
        )
        .await?
        .map_err(|e| format_remote_mcp_error("MCP prompts/list failed", e))?;
        Ok(PromptsListResult {
            prompts: result.prompts.into_iter().map(map_rmcp_prompt).collect(),
            next_cursor: result.next_cursor,
        })
    }

    pub async fn get_prompt(
        &self,
        name: &str,
        arguments: Option<HashMap<String, String>>,
    ) -> MCPRuntimeResult<PromptsGetResult> {
        let service = self.service().await?;

        let arguments = arguments.map(|args| {
            let mut obj = JsonObject::new();
            for (k, v) in args {
                obj.insert(k, Value::String(v));
            }
            obj
        });

        let mut params = GetPromptRequestParams::new(name.to_string());
        if let Some(arguments) = arguments {
            params = params.with_arguments(arguments);
        }
        let fut = service.peer().get_prompt(params);
        let result = Self::await_with_optional_timeout(
            self.request_timeout,
            fut,
            "MCP prompts/get timeout".to_string(),
        )
        .await?
        .map_err(|e| format_remote_mcp_error("MCP prompts/get failed", e))?;

        Ok(PromptsGetResult {
            description: result.description,
            messages: result
                .messages
                .into_iter()
                .map(map_rmcp_prompt_message)
                .collect(),
        })
    }

    pub async fn list_tools(&self, cursor: Option<String>) -> MCPRuntimeResult<ToolsListResult> {
        let service = self.service().await?;
        let fut = service
            .peer()
            .list_tools(Some(PaginatedRequestParams::default().with_cursor(cursor)));
        let result = Self::await_with_optional_timeout(
            self.request_timeout,
            fut,
            "MCP tools/list timeout".to_string(),
        )
        .await?
        .map_err(|e| format_remote_mcp_error("MCP tools/list failed", e))?;

        Ok(ToolsListResult {
            tools: result.tools.into_iter().map(map_rmcp_tool).collect(),
            next_cursor: result.next_cursor,
        })
    }

    pub async fn call_tool(
        &self,
        name: &str,
        arguments: Option<Value>,
    ) -> MCPRuntimeResult<MCPToolResult> {
        let service = self.service().await?;

        let arguments = match arguments {
            None => None,
            Some(Value::Object(map)) => Some(map),
            Some(other) => {
                return Err(MCPRuntimeError::validation(format!(
                    "MCP tool arguments must be an object, got: {}",
                    other
                )));
            }
        };

        let mut params = CallToolRequestParams::new(name.to_string());
        if let Some(arguments) = arguments {
            params = params.with_arguments(arguments);
        }
        let fut = service.peer().call_tool(params);
        let result = Self::await_with_optional_timeout(
            self.request_timeout,
            fut,
            "MCP tools/call timeout".to_string(),
        )
        .await?
        .map_err(|e| format_remote_mcp_error("MCP tools/call failed", e))?;

        Ok(map_rmcp_tool_result(result))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_default_headers_omits_placeholder_authorization_values() {
        let mut headers = HashMap::new();
        headers.insert(
            "Authorization".to_string(),
            "Bearer YOUR_API_KEY".to_string(),
        );
        headers.insert("X-Custom".to_string(), "ok".to_string());

        let built = RemoteMCPTransport::build_default_headers(&headers);
        assert!(
            !built.contains_key(reqwest::header::AUTHORIZATION),
            "placeholder Authorization header must be omitted"
        );
        assert_eq!(
            built.get("x-custom").and_then(|v| v.to_str().ok()),
            Some("ok")
        );
    }

    #[test]
    fn build_default_headers_keeps_real_authorization_values() {
        let mut headers = HashMap::new();
        headers.insert(
            "Authorization".to_string(),
            "eyJhbGciOiJIUzI1NiJ9.payload.sig".to_string(),
        );

        let built = RemoteMCPTransport::build_default_headers(&headers);
        assert_eq!(
            built
                .get(reqwest::header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok()),
            Some("Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig")
        );
    }

    #[test]
    fn format_remote_mcp_error_turns_raw_auth_and_jsonrpc_errors_into_actionable_text() {
        let err = format_remote_mcp_error(
            "Handshake failed",
            r#"TransportError: Auth required: Bearer error="insufficient_scope", scope="mcp:tools""#,
        );
        assert!(err.message().contains("insufficient_scope"));
        assert!(err.message().contains("Required scope: mcp:tools"));
        assert!(err.message().contains("Re-authorize"));

        let json_err = format_remote_mcp_error(
            "MCP tools/call failed",
            r#"Unexpected response: {"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"Rate limit exceeded"}}"#,
        );
        assert_eq!(json_err.message(), "MCP tools/call failed: Rate limit exceeded");
    }
}

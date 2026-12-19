//! JSON-RPC 2.0 / MCP server core for the local Flint orchestration server.
//!
//! The dispatcher is synchronous on purpose: every orchestration primitive is a
//! short in-process operation against the Flint worker/item/user/board stores,
//! and callers that need concurrency wrap the call in their own task. This keeps
//! the server usable from stdio, HTTP, and CLI fallback paths without binding it
//! to a particular async runtime.
//!
//! No path in this module may panic on malformed input: all JSON is treated as
//! untrusted, every lookup is checked, and errors become JSON-RPC error objects.

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::fmt;

/// Latest MCP protocol revision this server implements.
pub const LATEST_PROTOCOL_VERSION: &str = "2025-11-25";
/// Protocol revisions accepted from clients during `initialize`.
pub const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26"];
/// Advertised server name for capability handshakes.
pub const SERVER_NAME: &str = "flint-orchestration";
/// Advertised server version; keep in step with the product version.
pub const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// JSON-RPC 2.0 reserved and orchestrator-specific error codes.
pub mod error_code {
    pub const PARSE_ERROR: i64 = -32700;
    pub const INVALID_REQUEST: i64 = -32600;
    pub const METHOD_NOT_FOUND: i64 = -32601;
    pub const INVALID_PARAMS: i64 = -32602;
    pub const INTERNAL_ERROR: i64 = -32603;

    /// A requested worker/item/board/session record does not exist.
    pub const NOT_FOUND: i64 = -32001;
    /// Optimistic concurrency failure: the caller used a stale `expectedVersion`.
    pub const VERSION_CONFLICT: i64 = -32002;
    /// The single-cargo build slot is held by another worker.
    pub const CARGO_LOCK_BUSY: i64 = -32003;
    /// A board round/budget limit was exceeded.
    pub const BUDGET_EXCEEDED: i64 = -32004;
    /// The caller is not allowed to perform the operation in this scope.
    pub const FORBIDDEN: i64 = -32005;
    /// The operation is understood but unavailable in this build/configuration.
    pub const UNAVAILABLE: i64 = -32006;
}

/// Structured tool/server error that always maps to a JSON-RPC error object.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl McpToolError {
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
        }
    }

    pub fn with_data(mut self, data: Value) -> Self {
        self.data = Some(data);
        self
    }

    pub fn invalid_params(message: impl Into<String>) -> Self {
        Self::new(error_code::INVALID_PARAMS, message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(error_code::NOT_FOUND, message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(error_code::INTERNAL_ERROR, message)
    }

    pub fn version_conflict(expected: i64, actual: i64) -> Self {
        Self::new(
            error_code::VERSION_CONFLICT,
            format!("Item version conflict: expected {expected}, actual {actual}"),
        )
        .with_data(json!({ "expectedVersion": expected, "actualVersion": actual }))
    }

    pub fn cargo_lock_busy(holder: &str) -> Self {
        Self::new(
            error_code::CARGO_LOCK_BUSY,
            format!("Single-cargo build slot is held by worker {holder}"),
        )
        .with_data(json!({ "holder": holder }))
    }

    pub fn budget_exceeded(message: impl Into<String>) -> Self {
        Self::new(error_code::BUDGET_EXCEEDED, message)
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new(error_code::FORBIDDEN, message)
    }

    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::new(error_code::UNAVAILABLE, message)
    }
}

impl fmt::Display for McpToolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "MCP error {}: {}", self.code, self.message)
    }
}

impl std::error::Error for McpToolError {}

/// Tool definition advertised through `tools/list`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolDefinition {
    pub name: String,
    pub description: String,
    /// JSON Schema (object) for the tool arguments.
    pub input_schema: Value,
}

impl McpToolDefinition {
    pub fn new(
        name: impl Into<String>,
        description: impl Into<String>,
        input_schema: Value,
    ) -> Self {
        Self {
            name: name.into(),
            description: description.into(),
            input_schema,
        }
    }
}

/// Result payload of a successful `tools/call`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolCallResult {
    /// JSON value handed back to the model inside a text content block.
    pub value: Value,
    /// Set for tools that mutate state, so clients can distinguish reads.
    #[serde(default)]
    pub mutates: bool,
}

impl McpToolCallResult {
    pub fn read(value: Value) -> Self {
        Self {
            value,
            mutates: false,
        }
    }

    pub fn write(value: Value) -> Self {
        Self {
            value,
            mutates: true,
        }
    }

    /// MCP wire shape: one text content block carrying compact JSON.
    pub fn into_content(self) -> Value {
        let text = serde_json::to_string(&self.value).unwrap_or_else(|_| "null".to_string());
        json!({ "content": [{ "type": "text", "text": text }], "isError": false })
    }
}

/// Anything that can serve the Flint orchestration tool surface.
pub trait ToolProvider: Send + Sync {
    fn list_tools(&self) -> Vec<McpToolDefinition>;

    fn call_tool(&self, name: &str, arguments: &Value) -> Result<McpToolCallResult, McpToolError>;
}

/// Incoming JSON-RPC message, tolerant of both requests and notifications.
#[derive(Debug, Clone)]
pub struct RpcMessage {
    pub id: Option<Value>,
    pub method: String,
    pub params: Value,
}

impl RpcMessage {
    pub fn is_notification(&self) -> bool {
        self.id.is_none()
    }
}

/// Parse one newline-delimited stdio frame into a JSON-RPC message.
pub fn parse_request(line: &str) -> Result<RpcMessage, McpToolError> {
    let value: Value = serde_json::from_str(line).map_err(|error| {
        McpToolError::new(error_code::PARSE_ERROR, format!("Invalid JSON: {error}"))
    })?;
    let object = value.as_object().ok_or_else(|| {
        McpToolError::new(error_code::INVALID_REQUEST, "Request must be a JSON object")
    })?;

    if let Some(version) = object.get("jsonrpc") {
        if version.as_str() != Some("2.0") {
            return Err(McpToolError::new(
                error_code::INVALID_REQUEST,
                "Unsupported jsonrpc version; expected \"2.0\"",
            ));
        }
    }

    let method = object
        .get("method")
        .and_then(Value::as_str)
        .ok_or_else(|| McpToolError::new(error_code::INVALID_REQUEST, "Missing method"))?
        .to_string();

    let id = match object.get("id") {
        None | Some(Value::Null) => None,
        Some(value) => Some(value.clone()),
    };

    let params = object
        .get("params")
        .cloned()
        .unwrap_or(Value::Object(Map::new()));

    Ok(RpcMessage { id, method, params })
}

/// Encode one response/notification as a newline-delimited stdio frame.
pub fn encode_frame(message: &Value) -> Result<String, McpToolError> {
    let mut encoded = serde_json::to_string(message)
        .map_err(|error| McpToolError::internal(format!("Unable to encode frame: {error}")))?;
    encoded.push('\n');
    Ok(encoded)
}

fn response(id: &Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn error_response(id: &Value, error: &McpToolError) -> Value {
    let mut payload = json!({ "code": error.code, "message": error.message });
    if let Some(data) = &error.data {
        if let Some(object) = payload.as_object_mut() {
            object.insert("data".to_string(), data.clone());
        }
    }
    json!({ "jsonrpc": "2.0", "id": id, "error": payload })
}

/// Transport abstraction so the same dispatcher serves stdio and HTTP/SSE.
pub trait McpTransport {
    fn recv(&mut self) -> Result<Option<String>, McpToolError>;
    fn send(&mut self, frame: &str) -> Result<(), McpToolError>;
}

/// Newline-delimited stdio transport over any buffered reader/writer pair.
pub struct StdioTransport<R, W> {
    reader: R,
    writer: W,
}

impl<R, W> StdioTransport<R, W> {
    pub fn new(reader: R, writer: W) -> Self {
        Self { reader, writer }
    }
}

impl<R: std::io::BufRead, W: std::io::Write> McpTransport for StdioTransport<R, W> {
    fn recv(&mut self) -> Result<Option<String>, McpToolError> {
        let mut line = String::new();
        let read = self.reader.read_line(&mut line).map_err(|error| {
            McpToolError::internal(format!("Unable to read stdio frame: {error}"))
        })?;
        if read == 0 {
            return Ok(None);
        }
        Ok(Some(line))
    }

    fn send(&mut self, frame: &str) -> Result<(), McpToolError> {
        self.writer
            .write_all(frame.as_bytes())
            .and_then(|_| self.writer.flush())
            .map_err(|error| {
                McpToolError::internal(format!("Unable to write stdio frame: {error}"))
            })
    }
}

/// HTTP + SSE framing helpers for the optional local loopback transport.
///
/// The HTTP adapter stays outside this module (it owns the socket); this type
/// only guarantees identical request/response framing on both transports.
#[derive(Debug, Default, Clone, Copy)]
pub struct StreamableHttpFraming;

impl StreamableHttpFraming {
    /// `POST /mcp` body -> JSON-RPC response body (`None` for accepted notifications).
    pub fn handle_request(dispatcher: &McpServer, body: &str) -> Option<String> {
        dispatcher.handle_payload(body)
    }

    /// Wrap a response body as an SSE `message` event.
    pub fn sse_event(payload: &str) -> String {
        format!("event: message\ndata: {payload}\n\n")
    }
}

/// Server-side MCP dispatcher. Holds the tool provider and the negotiated
/// session state (auth token + workspace scope) for one client session.
pub struct McpServer {
    provider: std::sync::Arc<dyn ToolProvider>,
    auth_token: String,
    workspace_root: Option<String>,
    initialized: std::sync::atomic::AtomicBool,
}

impl McpServer {
    pub fn new(provider: std::sync::Arc<dyn ToolProvider>, auth_token: impl Into<String>) -> Self {
        Self {
            provider,
            auth_token: auth_token.into(),
            workspace_root: None,
            initialized: std::sync::atomic::AtomicBool::new(false),
        }
    }

    pub fn with_workspace_root(mut self, workspace_root: impl Into<String>) -> Self {
        self.workspace_root = Some(workspace_root.into());
        self
    }

    pub fn workspace_root(&self) -> Option<&str> {
        self.workspace_root.as_deref()
    }

    /// Enforce the per-session token at the HTTP boundary. Stdio sessions are
    /// scoped by process ownership and pass `Some(token)` from the spawn env.
    pub fn authorize(&self, presented: Option<&str>) -> Result<(), McpToolError> {
        match presented {
            Some(token) if token == self.auth_token => Ok(()),
            _ => Err(McpToolError::forbidden(
                "Missing or invalid MCP session token",
            )),
        }
    }

    pub fn is_initialized(&self) -> bool {
        self.initialized.load(std::sync::atomic::Ordering::Acquire)
    }

    /// Serve one transport until the peer closes it.
    pub fn serve<T: McpTransport>(&self, transport: &mut T) -> Result<(), McpToolError> {
        while let Some(frame) = transport.recv()? {
            if let Some(response) = self.handle_payload(&frame) {
                transport.send(&response)?;
            }
        }
        Ok(())
    }

    /// Handle one encoded payload. Returns `None` when no response is allowed
    /// (notifications such as `notifications/initialized`).
    pub fn handle_payload(&self, payload: &str) -> Option<String> {
        let trimmed = payload.trim();
        if trimmed.is_empty() {
            return None;
        }
        match parse_request(trimmed) {
            Ok(message) => self.handle_message(message),
            Err(error) => {
                // A parse failure has no trustworthy id; JSON-RPC requires null.
                let body = error_response(&Value::Null, &error);
                encode_frame(&body).ok()
            }
        }
    }

    fn handle_message(&self, message: RpcMessage) -> Option<String> {
        if message.is_notification() {
            if message.method == "notifications/initialized" {
                self.initialized
                    .store(true, std::sync::atomic::Ordering::Release);
            }
            return None;
        }
        let id = message.id.clone()?;
        let result = self.dispatch(&message.method, &message.params);
        let body = match result {
            Ok(value) => response(&id, value),
            Err(error) => error_response(&id, &error),
        };
        encode_frame(&body).ok()
    }

    /// Method dispatch for one request. Public so HTTP transports and tests can
    /// call it directly without re-encoding frames.
    pub fn dispatch(&self, method: &str, params: &Value) -> Result<Value, McpToolError> {
        match method {
            "initialize" => self.initialize(params),
            "ping" => Ok(json!({})),
            "tools/list" => self.list_tools(params),
            "tools/call" => self.call_tool(params),
            other => Err(McpToolError::new(
                error_code::METHOD_NOT_FOUND,
                format!("Method not found: {other}"),
            )),
        }
    }

    fn initialize(&self, params: &Value) -> Result<Value, McpToolError> {
        let object = params.as_object().unwrap_or(&Map::new()).clone();
        let requested = object
            .get("protocolVersion")
            .and_then(Value::as_str)
            .unwrap_or(LATEST_PROTOCOL_VERSION);
        let protocol_version = if SUPPORTED_PROTOCOL_VERSIONS.contains(&requested) {
            requested
        } else {
            LATEST_PROTOCOL_VERSION
        };
        Ok(json!({
            "protocolVersion": protocol_version,
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": { "name": SERVER_NAME, "version": SERVER_VERSION },
            "instructions": self.instructions(),
        }))
    }

    fn instructions(&self) -> String {
        let mut text = String::from(
            "Flint orchestration server. Workers are isolated agent processes; items are durable \
             mail-ledger records. Pass expectedVersion for every item mutation.",
        );
        if let Some(root) = &self.workspace_root {
            text.push_str(&format!(" Scoped workspace root: {root}."));
        }
        text
    }

    fn list_tools(&self, _params: &Value) -> Result<Value, McpToolError> {
        let tools: Vec<Value> = self
            .provider
            .list_tools()
            .into_iter()
            .map(|tool| {
                json!({
                    "name": tool.name,
                    "description": tool.description,
                    "inputSchema": tool.input_schema,
                })
            })
            .collect();
        Ok(json!({ "tools": tools }))
    }

    fn call_tool(&self, params: &Value) -> Result<Value, McpToolError> {
        let object = params
            .as_object()
            .ok_or_else(|| McpToolError::invalid_params("tools/call params must be an object"))?;
        let name = object
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| McpToolError::invalid_params("tools/call requires a string name"))?;
        let arguments = object
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| Value::Object(Map::new()));
        if !arguments.is_object() {
            return Err(McpToolError::invalid_params(
                "tools/call arguments must be an object",
            ));
        }
        // Validate when the provider advertises the tool; unknown names and
        // disabled families are classified by the provider itself.
        if let Some(definition) = self
            .provider
            .list_tools()
            .into_iter()
            .find(|tool| tool.name == name)
        {
            validate_against_schema(&definition.input_schema, &arguments).map_err(|detail| {
                let hint = argument_schema_hint(name, &detail);
                McpToolError::invalid_params(format!("Invalid arguments for {name}: {detail}{hint}"))
                    .with_data(json!({ "tool": name }))
            })?;
        }
        let result = self.provider.call_tool(name, &arguments)?;
        Ok(result.into_content())
    }
}

/// Actionable hint appended to common schema validation mistakes made by models.
pub fn argument_schema_hint(tool: &str, detail: &str) -> &'static str {
    match tool {
        "job_start" if detail.contains("unexpected property description") => {
            " (use `title` instead of `description`)"
        }
        "job_start" if detail.contains("missing required property sessionId") => {
            " (pass the active Flint sessionId)"
        }
        "job_status" if detail.contains("unexpected property tail") => {
            " (use `tailLines` instead of `tail`)"
        }
        "memory_search" if detail.contains("queries") => " (use singular `query` string)",
        "memory_search" if detail.contains("scopes") => " (use singular `scope` string)",
        _ => "",
    }
}

/// Strict JSON Schema subset validator used for tool argument gating.
///
/// Supported keywords: `type`, `required`, `properties`, `enum`, `items`,
/// `minItems`, `maxItems`, `minimum`, `maximum`, `minLength`, `maxLength`,
/// `additionalProperties` (boolean), and `oneOf`-free union `type` arrays.
pub fn validate_against_schema(schema: &Value, value: &Value) -> Result<(), String> {
    let schema = schema
        .as_object()
        .ok_or_else(|| "schema must be an object".to_string())?;
    validate_object_schema(schema, value)
}

fn type_matches(expected: &str, value: &Value) -> bool {
    match expected {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "number" => value.is_number(),
        "integer" => value.as_i64().is_some() || value.as_u64().is_some(),
        "boolean" => value.is_boolean(),
        "null" => value.is_null(),
        _ => true,
    }
}

fn validate_object_schema(schema: &Map<String, Value>, value: &Value) -> Result<(), String> {
    if let Some(expected) = schema.get("type") {
        let matches = match expected {
            Value::String(name) => type_matches(name, value),
            Value::Array(names) => names
                .iter()
                .filter_map(Value::as_str)
                .any(|name| type_matches(name, value)),
            _ => true,
        };
        if !matches {
            return Err(format!(
                "expected type {}, found {}",
                expected,
                json_type_name(value)
            ));
        }
    }

    if let Some(options) = schema.get("enum").and_then(Value::as_array) {
        if !options.iter().any(|option| option == value) {
            return Err(format!("value not in enum for {value}"));
        }
    }

    if let Some(text) = value.as_str() {
        if let Some(min) = schema.get("minLength").and_then(Value::as_u64) {
            if (text.chars().count() as u64) < min {
                return Err(format!("string shorter than {min}"));
            }
        }
        if let Some(max) = schema.get("maxLength").and_then(Value::as_u64) {
            if (text.chars().count() as u64) > max {
                return Err(format!("string longer than {max}"));
            }
        }
    }

    if let Some(number) = value.as_f64() {
        if let Some(minimum) = schema.get("minimum").and_then(Value::as_f64) {
            if number < minimum {
                return Err(format!("number below minimum {minimum}"));
            }
        }
        if let Some(maximum) = schema.get("maximum").and_then(Value::as_f64) {
            if number > maximum {
                return Err(format!("number above maximum {maximum}"));
            }
        }
    }

    if let Some(items) = value.as_array() {
        if let Some(min) = schema.get("minItems").and_then(Value::as_u64) {
            if (items.len() as u64) < min {
                return Err(format!("array shorter than {min}"));
            }
        }
        if let Some(max) = schema.get("maxItems").and_then(Value::as_u64) {
            if (items.len() as u64) > max {
                return Err(format!("array longer than {max}"));
            }
        }
        if let Some(item_schema) = schema.get("items").and_then(Value::as_object) {
            for (index, item) in items.iter().enumerate() {
                validate_object_schema(item_schema, item)
                    .map_err(|detail| format!("items[{index}]: {detail}"))?;
            }
        }
    }

    if let Some(object) = value.as_object() {
        if let Some(required) = schema.get("required").and_then(Value::as_array) {
            for key in required.iter().filter_map(Value::as_str) {
                if !object.contains_key(key) {
                    return Err(format!("missing required property {key}"));
                }
            }
        }
        let properties = schema.get("properties").and_then(Value::as_object);
        if let Some(properties) = properties {
            for (key, property_schema) in properties {
                if let (Some(property_value), Some(property_schema)) =
                    (object.get(key), property_schema.as_object())
                {
                    validate_object_schema(property_schema, property_value)
                        .map_err(|detail| format!("{key}: {detail}"))?;
                }
            }
            if schema.get("additionalProperties") == Some(&Value::Bool(false)) {
                for key in object.keys() {
                    if !properties.contains_key(key) {
                        return Err(format!("unexpected property {key}"));
                    }
                }
            }
        }
    }

    Ok(())
}

fn json_type_name(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

/// Build a JSON Schema object with `additionalProperties: false`.
pub fn object_schema(properties: Vec<(&'static str, Value)>, required: &[&str]) -> Value {
    let mut props = Map::new();
    for (name, schema) in properties {
        props.insert(name.to_string(), schema);
    }
    json!({
        "type": "object",
        "properties": props,
        "required": required,
        "additionalProperties": false,
    })
}

/// Convenience schema helpers shared by the primitive definitions.
pub mod schema {
    use serde_json::{json, Value};

    pub fn string() -> Value {
        json!({ "type": "string" })
    }

    pub fn non_empty_string() -> Value {
        json!({ "type": "string", "minLength": 1 })
    }

    pub fn boolean() -> Value {
        json!({ "type": "boolean" })
    }

    pub fn integer(min: i64) -> Value {
        json!({ "type": "integer", "minimum": min })
    }

    pub fn array_of(items: Value) -> Value {
        json!({ "type": "array", "items": items })
    }
}

//! Zero-context-tax MCP CLI client (`flint-freehand mcp tools|call`).
//!
//! Keeps Freehand's single-tool (`bash`) design completely intact while giving the model instant
//! on-demand access to ALL configured MCP servers (including Flint's `flint-orchestration`
//! loopback server, `slipwing`, and user Stdio/Streamable-HTTP MCP servers). No tool schema enters
//! the model's context window until the model explicitly queries `mcp tools <server>`.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;

use base64::Engine;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};

use crate::config::FREEHAND_VERSION;
use crate::providers::build_http_client;

pub const MCP_PROTOCOL_VERSION: &str = "2025-06-18";
pub const MCP_CONFIG_ENV: &str = "FLINT_FREEHAND_MCP_CONFIG";
pub const DEFAULT_MCP_TIMEOUT_S: u64 = 120;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct McpServerSpec {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub env: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub headers: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct McpConfigFile {
    #[serde(default)]
    pub mcp_servers: HashMap<String, McpServerSpec>,
}

#[derive(Debug, thiserror::Error)]
pub enum McpError {
    #[error("{0}")]
    Message(String),
}

/// Expand `${VAR}` references from process environment.
pub fn expand_env_vars(raw: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}").expect("valid regex"));
    re.replace_all(raw, |caps: &regex::Captures<'_>| {
        std::env::var(&caps[1]).unwrap_or_default()
    })
    .into_owned()
}

/// Build the first-turn `<mcp_servers>` note telling the model which MCP servers are available
/// without paying any fixed tool-schema context tax.
pub fn build_mcp_prompt_note(server_names: &[String], cli_command: &str) -> String {
    let mut lines = vec![
        "<mcp_servers>".to_string(),
        format!(
            "MCP servers available on demand from bash (zero context tax until inspected): `{cli_command} tools <server>` lists a server's tools, `{cli_command} tools <server> <tool>` shows one with its JSON input schema, and `{cli_command} call <server> <tool> '<JSON arguments>'` invokes it."
        ),
    ];
    for name in server_names {
        lines.push(format!("- {name}"));
    }
    lines.push("</mcp_servers>".to_string());
    lines.join("\n")
}

/// Load MCP server map from an explicit path or `$FLINT_FREEHAND_MCP_CONFIG`.
pub fn load_mcp_config(explicit: Option<&Path>) -> Result<HashMap<String, McpServerSpec>, McpError> {
    let path = match explicit {
        Some(p) => p.to_path_buf(),
        None => std::env::var(MCP_CONFIG_ENV)
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .ok_or_else(|| {
                McpError::Message(format!(
                    "no MCP config specified (pass --config or set {MCP_CONFIG_ENV})"
                ))
            })?,
    };
    let raw = std::fs::read_to_string(&path).map_err(|e| {
        McpError::Message(format!("could not read MCP config '{}': {e}", path.display()))
    })?;
    let val: Value = serde_json::from_str(&raw)
        .map_err(|e| McpError::Message(format!("invalid MCP config JSON: {e}")))?;

    // Accept either `{"mcp_servers": {...}}` or `{"mcpServers": {...}}` or a direct server map.
    let map_val = val
        .get("mcp_servers")
        .or_else(|| val.get("mcpServers"))
        .unwrap_or(&val);
    let servers: HashMap<String, McpServerSpec> = serde_json::from_value(map_val.clone())
        .map_err(|e| McpError::Message(format!("invalid mcp_servers object: {e}")))?;
    Ok(servers
        .into_iter()
        .filter(|(_, s)| s.command.is_some() || s.url.is_some())
        .collect())
}

enum Transport {
    Stdio(StdioTransport),
    Http(HttpTransport),
}

struct StdioTransport {
    child: Child,
    stdin: ChildStdin,
    rx: tokio::sync::mpsc::UnboundedReceiver<Option<Value>>,
    stderr_lines: std::sync::Arc<std::sync::Mutex<VecDeque<String>>>,
}

impl StdioTransport {
    async fn spawn(spec: &McpServerSpec) -> Result<Self, McpError> {
        let program = spec
            .command
            .as_deref()
            .ok_or_else(|| McpError::Message("stdio MCP server missing command".into()))?;
        let mut cmd = Command::new(program);
        cmd.args(&spec.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(cwd) = spec.cwd.as_deref().filter(|s| !s.is_empty()) {
            cmd.current_dir(cwd);
        }
        for (k, v) in &spec.env {
            cmd.env(k, expand_env_vars(v));
        }
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| McpError::Message(format!("could not start `{program}`: {e}")))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| McpError::Message("stdio MCP server stdin unavailable".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| McpError::Message("stdio MCP server stdout unavailable".into()))?;
        let stderr = child.stderr.take();

        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let stderr_lines = std::sync::Arc::new(std::sync::Mutex::new(VecDeque::with_capacity(40)));

        let stderr_for_out = stderr_lines.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                match serde_json::from_str::<Value>(trimmed) {
                    Ok(msg) => {
                        let _ = tx.send(Some(msg));
                    }
                    Err(_) => {
                        if let Ok(mut q) = stderr_for_out.lock() {
                            if q.len() >= 40 {
                                q.pop_front();
                            }
                            q.push_back(trimmed.to_string());
                        }
                    }
                }
            }
            let _ = tx.send(None);
        });

        if let Some(stderr) = stderr {
            let stderr_buf = stderr_lines.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    if let Ok(mut q) = stderr_buf.lock() {
                        if q.len() >= 40 {
                            q.pop_front();
                        }
                        q.push_back(line);
                    }
                }
            });
        }

        Ok(Self {
            child,
            stdin,
            rx,
            stderr_lines,
        })
    }

    fn stderr_note(&self) -> String {
        if let Ok(q) = self.stderr_lines.lock() {
            let joined: String = q.iter().cloned().collect::<Vec<_>>().join("\n");
            let trimmed = joined.trim();
            if !trimmed.is_empty() {
                let tail: String = trimmed
                    .chars()
                    .rev()
                    .take(2000)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect();
                return format!("; it said:\n{tail}");
            }
        }
        String::new()
    }

    async fn send(&mut self, msg: &Value) -> Result<(), McpError> {
        let mut line = serde_json::to_string(msg)
            .map_err(|e| McpError::Message(format!("JSON encode failed: {e}")))?;
        line.push('\n');
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|_| McpError::Message(format!("the server stopped{}", self.stderr_note())))?;
        self.stdin
            .flush()
            .await
            .map_err(|_| McpError::Message(format!("the server stopped{}", self.stderr_note())))
    }

    async fn recv(&mut self, timeout: Duration) -> Result<Value, McpError> {
        match tokio::time::timeout(timeout, self.rx.recv()).await {
            Ok(Some(Some(msg))) => Ok(msg),
            Ok(Some(None)) | Ok(None) => {
                let code = self
                    .child
                    .try_wait()
                    .ok()
                    .flatten()
                    .and_then(|s| s.code())
                    .unwrap_or(-1);
                Err(McpError::Message(format!(
                    "the server stopped (exit status {code}){}",
                    self.stderr_note()
                )))
            }
            Err(_) => Err(McpError::Message(format!(
                "no answer from the server in {}s{}",
                timeout.as_secs(),
                self.stderr_note()
            ))),
        }
    }

    async fn close(mut self) {
        drop(self.stdin);
        if tokio::time::timeout(Duration::from_secs(2), self.child.wait())
            .await
            .is_err()
        {
            let _ = self.child.kill().await;
        }
    }
}

struct HttpTransport {
    url: String,
    headers: HashMap<String, String>,
    session: Option<String>,
    protocol_version: Option<String>,
    inbox: VecDeque<Value>,
    client: reqwest::Client,
}

impl HttpTransport {
    fn new(spec: &McpServerSpec, timeout_s: u64) -> Result<Self, McpError> {
        let url = spec
            .url
            .as_deref()
            .ok_or_else(|| McpError::Message("HTTP MCP server missing url".into()))?
            .to_string();
        let headers = spec
            .headers
            .iter()
            .map(|(k, v)| (k.clone(), expand_env_vars(v)))
            .collect();
        let client = build_http_client(false, timeout_s * 1000, &url, None)
            .map_err(|e| McpError::Message(e.to_string()))?;
        Ok(Self {
            url,
            headers,
            session: None,
            protocol_version: None,
            inbox: VecDeque::new(),
            client,
        })
    }

    async fn send(&mut self, msg: &Value) -> Result<(), McpError> {
        let mut req = self
            .client
            .post(&self.url)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream");
        for (k, v) in &self.headers {
            req = req.header(k.as_str(), v.as_str());
        }
        if let Some(s) = &self.session {
            req = req.header("Mcp-Session-Id", s.as_str());
        }
        if let Some(v) = &self.protocol_version {
            req = req.header("MCP-Protocol-Version", v.as_str());
        }
        let resp = req
            .json(msg)
            .send()
            .await
            .map_err(|e| McpError::Message(format!("could not reach {}: {e}", self.url)))?;
        let status = resp.status().as_u16();
        let headers = resp.headers().clone();
        if let Some(sid) = headers
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .filter(|s| !s.is_empty())
        {
            self.session = Some(sid.to_string());
        }
        if status >= 400 {
            let detail = resp.text().await.unwrap_or_default();
            let short: String = detail.trim().chars().take(500).collect();
            return Err(McpError::Message(if short.is_empty() {
                format!("the server answered HTTP {status}")
            } else {
                format!("the server answered HTTP {status}: {short}")
            }));
        }
        let ctype = headers
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let body = resp.text().await.unwrap_or_default();
        if ctype == "text/event-stream" {
            let mut data_buf = Vec::new();
            for raw_line in body.lines() {
                let line = raw_line.trim_end_matches('\r');
                if let Some(rest) = line.strip_prefix("data:") {
                    data_buf.push(rest.trim_start());
                } else if line.is_empty() && !data_buf.is_empty() {
                    self.push_json(&data_buf.join("\n"));
                    data_buf.clear();
                }
            }
            if !data_buf.is_empty() {
                self.push_json(&data_buf.join("\n"));
            }
        } else if !body.trim().is_empty() {
            self.push_json(&body);
        }
        Ok(())
    }

    fn push_json(&mut self, text: &str) {
        if let Ok(val) = serde_json::from_str::<Value>(text) {
            match val {
                Value::Array(arr) => {
                    for item in arr {
                        if item.is_object() {
                            self.inbox.push_back(item);
                        }
                    }
                }
                Value::Object(_) => self.inbox.push_back(val),
                _ => {}
            }
        }
    }

    fn recv(&mut self) -> Result<Value, McpError> {
        self.inbox.pop_front().ok_or_else(|| {
            McpError::Message("the server's answer did not hold the requested reply".into())
        })
    }
}

/// One-shot or multi-call MCP JSON-RPC client supporting both Stdio and Streamable HTTP.
pub struct McpClient {
    transport: Transport,
    timeout: Duration,
    next_id: u64,
}

impl McpClient {
    pub async fn connect(spec: &McpServerSpec, timeout_s: u64) -> Result<Self, McpError> {
        let transport = if spec.url.is_some() {
            Transport::Http(HttpTransport::new(spec, timeout_s)?)
        } else {
            Transport::Stdio(StdioTransport::spawn(spec).await?)
        };
        let mut client = Self {
            transport,
            timeout: Duration::from_secs(timeout_s.max(1)),
            next_id: 0,
        };
        let hello = client
            .request(
                "initialize",
                Some(json!({
                    "protocolVersion": MCP_PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": { "name": "flint-freehand", "version": FREEHAND_VERSION }
                })),
            )
            .await?;
        if let Transport::Http(ref mut http) = client.transport {
            http.protocol_version = Some(
                hello
                    .get("protocolVersion")
                    .and_then(Value::as_str)
                    .unwrap_or(MCP_PROTOCOL_VERSION)
                    .to_string(),
            );
        }
        client
            .send_raw(&json!({
                "jsonrpc": "2.0",
                "method": "notifications/initialized"
            }))
            .await?;
        Ok(client)
    }

    async fn send_raw(&mut self, msg: &Value) -> Result<(), McpError> {
        match &mut self.transport {
            Transport::Stdio(s) => s.send(msg).await,
            Transport::Http(h) => h.send(msg).await,
        }
    }

    async fn recv_raw(&mut self) -> Result<Value, McpError> {
        let timeout = self.timeout;
        match &mut self.transport {
            Transport::Stdio(s) => s.recv(timeout).await,
            Transport::Http(h) => h.recv(),
        }
    }

    pub async fn request(&mut self, method: &str, params: Option<Value>) -> Result<Value, McpError> {
        self.next_id += 1;
        let wanted = self.next_id;
        let mut req = json!({
            "jsonrpc": "2.0",
            "id": wanted,
            "method": method
        });
        if let Some(p) = params {
            req["params"] = p;
        }
        self.send_raw(&req).await?;

        loop {
            let message = self.recv_raw().await?;
            if let Some(srv_method) = message.get("method").and_then(Value::as_str) {
                if let Some(srv_id) = message.get("id") {
                    let reply = if srv_method == "ping" {
                        json!({ "jsonrpc": "2.0", "id": srv_id, "result": {} })
                    } else {
                        json!({
                            "jsonrpc": "2.0",
                            "id": srv_id,
                            "error": { "code": -32601, "message": "not supported by this client" }
                        })
                    };
                    let _ = self.send_raw(&reply).await;
                }
                continue;
            }
            if message.get("id").and_then(Value::as_u64) != Some(wanted) {
                continue;
            }
            if let Some(err) = message.get("error").filter(|v| !v.is_null()) {
                let msg = err
                    .get("message")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
                    .unwrap_or_else(|| err.to_string());
                return Err(McpError::Message(msg));
            }
            return Ok(message.get("result").cloned().unwrap_or_else(|| json!({})));
        }
    }

    pub async fn list_tools(&mut self) -> Result<Vec<Value>, McpError> {
        let mut found = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..50 {
            let params = cursor.as_ref().map(|c| json!({ "cursor": c }));
            let page = self.request("tools/list", params).await?;
            if let Some(tools) = page.get("tools").and_then(Value::as_array) {
                for t in tools {
                    if t.get("name").and_then(Value::as_str).is_some() {
                        found.push(t.clone());
                    }
                }
            }
            cursor = page
                .get("nextCursor")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            if cursor.is_none() {
                break;
            }
        }
        Ok(found)
    }

    pub async fn call_tool(&mut self, tool: &str, arguments: Value) -> Result<Value, McpError> {
        self.request(
            "tools/call",
            Some(json!({ "name": tool, "arguments": arguments })),
        )
        .await
    }

    pub async fn close(self) {
        if let Transport::Stdio(s) = self.transport {
            s.close().await;
        }
    }
}

/// Format an MCP `tools/call` result into readable text, saving binary image/audio parts to disk.
pub fn format_tool_result(result: &Value, save_dir: Option<&Path>) -> String {
    let mut out = Vec::new();
    if let Some(parts) = result.get("content").and_then(Value::as_array) {
        for part in parts {
            let Some(obj) = part.as_object() else {
                continue;
            };
            match obj.get("type").and_then(Value::as_str).unwrap_or("") {
                "text" => {
                    out.push(
                        obj.get("text")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                    );
                }
                kind @ ("image" | "audio") => {
                    if let Some(b64) = obj.get("data").and_then(Value::as_str) {
                        let mime = obj
                            .get("mimeType")
                            .and_then(Value::as_str)
                            .unwrap_or("application/octet-stream");
                        let raw_ext = mime
                            .split('/')
                            .nth(1)
                            .unwrap_or("bin")
                            .split(['+', ';'])
                            .next()
                            .unwrap_or("bin")
                            .trim()
                            .to_ascii_lowercase();
                        let ext = if !raw_ext.is_empty()
                            && raw_ext.len() <= 10
                            && raw_ext.bytes().all(|b| b.is_ascii_alphanumeric())
                        {
                            raw_ext
                        } else {
                            "bin".to_string()
                        };
                        let dir = save_dir.map(PathBuf::from).unwrap_or_else(|| {
                            let d = std::env::temp_dir()
                                .join(format!("flint-mcp-{}", uuid::Uuid::new_v4().simple()));
                            let _ = std::fs::create_dir_all(&d);
                            d
                        });
                        let file_path = dir.join(format!("{kind}-{}.{ext}", out.len() + 1));
                        match base64::engine::general_purpose::STANDARD.decode(b64) {
                            Ok(bytes) => match std::fs::write(&file_path, bytes) {
                                Ok(()) => out.push(format!(
                                    "[{kind} ({mime}) saved to {}]",
                                    file_path.display()
                                )),
                                Err(e) => {
                                    out.push(format!("[{kind} ({mime}) could not be saved: {e}]"))
                                }
                            },
                            Err(e) => {
                                out.push(format!("[{kind} ({mime}) invalid base64: {e}]"))
                            }
                        }
                    }
                }
                "resource" => {
                    if let Some(res) = obj.get("resource").and_then(Value::as_object) {
                        if let Some(txt) = res.get("text").and_then(Value::as_str) {
                            out.push(txt.to_string());
                        } else {
                            let uri = res.get("uri").and_then(Value::as_str).unwrap_or("");
                            out.push(format!("[resource {uri}]"));
                        }
                    }
                }
                "resource_link" => {
                    let uri = obj.get("uri").and_then(Value::as_str).unwrap_or("");
                    out.push(format!("[resource {uri}]"));
                }
                _ => out.push(part.to_string()),
            }
        }
    }
    if out.is_empty() {
        if let Some(sc) = result.get("structuredContent").filter(|v| !v.is_null()) {
            out.push(serde_json::to_string_pretty(sc).unwrap_or_else(|_| sc.to_string()));
        }
    }
    out.join("\n")
}

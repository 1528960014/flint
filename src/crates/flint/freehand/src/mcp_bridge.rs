//! Per-session loopback MCP CLI bridge (`flint-mcp`).
//!
//! When Flint-Freehand runs embedded in-process inside Flint Desktop (`flint-desktop.exe`), a
//! standalone `flint-freehand` binary may not be on `PATH`. This lightweight per-session loopback
//! HTTP bridge + `.bin/flint-mcp` POSIX/Windows wrapper lets the model run:
//!
//!   flint-mcp tools <server> [tool]
//!   flint-mcp call <server> <tool> '<JSON arguments>'
//!
//! inside any bash pipeline (`| jq`, redirects, loops) with ZERO external binaries and ZERO
//! fixed tool-schema context tax!

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

use crate::mcp_cli::{format_tool_result, McpClient, McpServerSpec};

/// Active per-session MCP loopback proxy + generated `.bin` directory for child `PATH`.
pub struct SessionMcpBridge {
    bin_dir: PathBuf,
    server_names: Vec<String>,
    shutdown: CancellationToken,
}

impl SessionMcpBridge {
    /// Start an ephemeral `127.0.0.1:0` loopback bridge for `servers` and write `.bin/flint-mcp`
    /// (plus `.bin/flint-mcp.cmd` for Windows PowerShell fallback).
    pub async fn start(
        session_dir: &Path,
        servers: HashMap<String, McpServerSpec>,
    ) -> std::io::Result<Option<Self>> {
        if servers.is_empty() {
            return Ok(None);
        }

        let mut server_names: Vec<String> = servers.keys().cloned().collect();
        server_names.sort();

        // Persist the resolved config for diagnostics & standalone CLI compatibility.
        let cfg_path = session_dir.join(".state").join("mcp_servers.json");
        if let Some(parent) = cfg_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let _ = fs::write(
            &cfg_path,
            serde_json::to_string_pretty(&json!({ "mcp_servers": &servers })).unwrap_or_default(),
        );

        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let token = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );

        let bin_dir = session_dir.join(".bin");
        fs::create_dir_all(&bin_dir)?;
        let outputs_dir = session_dir.join("log").join("outputs");
        fs::create_dir_all(&outputs_dir)?;

        write_shim_scripts(&bin_dir, port, &token)?;

        let shutdown = CancellationToken::new();
        let cancel_loop = shutdown.clone();
        let servers = Arc::new(servers);
        let expected_auth = format!("Bearer {token}");

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    _ = cancel_loop.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { continue };
                        let servers = servers.clone();
                        let expected_auth = expected_auth.clone();
                        let outputs_dir = outputs_dir.clone();
                        tokio::spawn(async move {
                            let _ = handle_connection(stream, &expected_auth, &servers, &outputs_dir).await;
                        });
                    }
                }
            }
        });

        Ok(Some(Self {
            bin_dir,
            server_names,
            shutdown,
        }))
    }

    pub fn bin_dir(&self) -> &Path {
        &self.bin_dir
    }

    pub fn server_names(&self) -> &[String] {
        &self.server_names
    }
}

impl Drop for SessionMcpBridge {
    fn drop(&mut self) {
        self.shutdown.cancel();
    }
}

fn write_shim_scripts(bin_dir: &Path, port: u16, token: &str) -> std::io::Result<()> {
    // POSIX / Git Bash executable script (`flint-mcp`)
    let sh_path = bin_dir.join("flint-mcp");
    let sh_body = format!(
        "#!/usr/bin/env bash\n\
set -euo pipefail\n\
OP=\"${{1:-}}\"\n\
SERVER=\"${{2:-}}\"\n\
if [[ \"$OP\" == \"tools\" ]]; then\n\
  TOOL=\"${{3:-}}\"\n\
  if [[ -z \"$SERVER\" ]]; then\n\
    echo \"Usage: flint-mcp tools <server> [tool]\" >&2\n\
    exit 2\n\
  fi\n\
  URL=\"http://127.0.0.1:{port}/tools\"\n\
  BODY=\"$(printf '{{\"server\":\"%s\",\"tool\":\"%s\"}}' \"$SERVER\" \"$TOOL\")\"\n\
  curl --noproxy '*' -sS --fail-with-body -H \"Authorization: Bearer {token}\" -H \"Content-Type: application/json\" -X POST --data-binary \"$BODY\" \"$URL\"\n\
elif [[ \"$OP\" == \"call\" ]]; then\n\
  TOOL=\"${{3:-}}\"\n\
  if [[ $# -ge 4 && -n \"${{4}}\" ]]; then\n\
    ARGS=\"$4\"\n\
  else\n\
    ARGS='{{}}'\n\
  fi\n\
  if [[ -z \"$SERVER\" || -z \"$TOOL\" ]]; then\n\
    echo \"Usage: flint-mcp call <server> <tool> '<JSON arguments>'\" >&2\n\
    exit 2\n\
  fi\n\
  URL=\"http://127.0.0.1:{port}/call\"\n\
  curl --noproxy '*' -sS --fail-with-body -H \"Authorization: Bearer {token}\" -H \"Content-Type: application/json\" -H \"X-MCP-Server: $SERVER\" -H \"X-MCP-Tool: $TOOL\" -X POST --data-binary \"$ARGS\" \"$URL\"\n\
else\n\
  echo \"Usage: flint-mcp tools <server> [tool] | flint-mcp call <server> <tool> '<JSON>'\" >&2\n\
  exit 2\n\
fi\n"
    );
    fs::write(&sh_path, sh_body)?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&sh_path, fs::Permissions::from_mode(0o700));
    }

    // Windows PowerShell / cmd fallback (`flint-mcp.cmd`)
    #[cfg(windows)]
    {
        let cmd_path = bin_dir.join("flint-mcp.cmd");
        let cmd_body = format!(
            "@echo off\r\n\
setlocal enabledelayedexpansion\r\n\
set \"OP=%~1\"\r\n\
set \"SERVER=%~2\"\r\n\
set \"TOOL=%~3\"\r\n\
if /I \"%OP%\"==\"tools\" (\r\n\
  curl.exe -sS --fail-with-body -H \"Authorization: Bearer {token}\" -H \"Content-Type: application/json\" -X POST -d \"{{\\\"server\\\":\\\"%SERVER%\\\",\\\"tool\\\":\\\"%TOOL%\\\"}}\" \"http://127.0.0.1:{port}/tools\"\r\n\
  exit /b %ERRORLEVEL%\r\n\
)\r\n\
if /I \"%OP%\"==\"call\" (\r\n\
  set \"ARGS=%~4\"\r\n\
  if \"%ARGS%\"==\"\" set \"ARGS={{}}\"\r\n\
  curl.exe -sS --fail-with-body -H \"Authorization: Bearer {token}\" -H \"Content-Type: application/json\" -H \"X-MCP-Server: %SERVER%\" -H \"X-MCP-Tool: %TOOL%\" -X POST --data-raw \"!ARGS!\" \"http://127.0.0.1:{port}/call\"\r\n\
  exit /b %ERRORLEVEL%\r\n\
)\r\n\
echo Usage: flint-mcp tools ^<server^> [tool] ^| flint-mcp call ^<server^> ^<tool^> ^<JSON^> 1>&2\r\n\
exit /b 2\r\n"
        );
        fs::write(&cmd_path, cmd_body)?;
    }

    Ok(())
}

async fn handle_connection(
    stream: tokio::net::TcpStream,
    expected_auth: &str,
    servers: &HashMap<String, McpServerSpec>,
    outputs_dir: &Path,
) -> std::io::Result<()> {
    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);

    let mut request_line = String::new();
    if reader.read_line(&mut request_line).await? == 0 {
        return Ok(());
    }
    let path = request_line
        .split_whitespace()
        .nth(1)
        .unwrap_or("/")
        .to_string();

    let mut headers: HashMap<String, String> = HashMap::new();
    let mut content_length: usize = 0;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).await? == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_string();
            if key == "content-length" {
                content_length = val.parse().unwrap_or(0);
            }
            headers.insert(key, val);
        }
    }

    if headers.get("authorization").map(String::as_str) != Some(expected_auth) {
        return write_http(&mut write_half, 401, "unauthorized\n").await;
    }

    let mut body = vec![0u8; content_length.min(16 * 1024 * 1024)];
    if !body.is_empty() {
        reader.read_exact(&mut body).await?;
    }
    let body_str = String::from_utf8_lossy(&body).to_string();

    match path.as_str() {
        "/tools" => {
            let Ok(req) = serde_json::from_str::<Value>(&body_str) else {
                return write_http(&mut write_half, 400, "invalid JSON body\n").await;
            };
            let server_name = req.get("server").and_then(Value::as_str).unwrap_or("");
            let tool_filter = req
                .get("tool")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let Some(spec) = servers.get(server_name) else {
                let mut names: Vec<&String> = servers.keys().collect();
                names.sort();
                return write_http(
                    &mut write_half,
                    404,
                    &format!("unknown MCP server '{server_name}'; available: {:?}\n", names),
                )
                .await;
            };
            let mut client = match McpClient::connect(spec, 60).await {
                Ok(c) => c,
                Err(e) => return write_http(&mut write_half, 502, &format!("{e}\n")).await,
            };
            let tools = match client.list_tools().await {
                Ok(t) => t,
                Err(e) => {
                    client.close().await;
                    return write_http(&mut write_half, 502, &format!("{e}\n")).await;
                }
            };
            client.close().await;

            if let Some(target) = tool_filter {
                if let Some(found) = tools
                    .iter()
                    .find(|t| t.get("name").and_then(Value::as_str) == Some(target))
                {
                    let pretty = serde_json::to_string_pretty(found).unwrap_or_default();
                    write_http(&mut write_half, 200, &format!("{pretty}\n")).await
                } else {
                    write_http(
                        &mut write_half,
                        404,
                        &format!("tool '{target}' not found on server '{server_name}'\n"),
                    )
                    .await
                }
            } else {
                let mut lines = Vec::new();
                for t in &tools {
                    let name = t.get("name").and_then(Value::as_str).unwrap_or("");
                    let desc = t
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .lines()
                        .next()
                        .unwrap_or("");
                    if desc.is_empty() {
                        lines.push(name.to_string());
                    } else {
                        lines.push(format!("{name}: {desc}"));
                    }
                }
                write_http(&mut write_half, 200, &format!("{}\n", lines.join("\n"))).await
            }
        }
        "/call" => {
            let server_name = headers
                .get("x-mcp-server")
                .map(String::as_str)
                .unwrap_or("");
            let tool_name = headers.get("x-mcp-tool").map(String::as_str).unwrap_or("");
            let Some(spec) = servers.get(server_name) else {
                return write_http(
                    &mut write_half,
                    404,
                    &format!("unknown MCP server '{server_name}'\n"),
                )
                .await;
            };
            let args: Value = if body_str.trim().is_empty() {
                json!({})
            } else {
                match serde_json::from_str::<Value>(&body_str) {
                    Ok(v) if v.is_object() => v,
                    Ok(_) => {
                        return write_http(
                            &mut write_half,
                            400,
                            "MCP tool arguments must be a JSON object\n",
                        )
                        .await
                    }
                    Err(e) => {
                        return write_http(&mut write_half, 400, &format!("invalid JSON args: {e}\n"))
                            .await
                    }
                }
            };
            let mut client = match McpClient::connect(spec, 120).await {
                Ok(c) => c,
                Err(e) => return write_http(&mut write_half, 502, &format!("{e}\n")).await,
            };
            let res = client.call_tool(tool_name, args).await;
            client.close().await;
            match res {
                Ok(result) => {
                    let is_err = result
                        .get("isError")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let rendered = format_tool_result(&result, Some(outputs_dir));
                    write_http(
                        &mut write_half,
                        if is_err { 400 } else { 200 },
                        &format!("{rendered}\n"),
                    )
                    .await
                }
                Err(e) => write_http(&mut write_half, 502, &format!("{e}\n")).await,
            }
        }
        _ => write_http(&mut write_half, 404, "not found\n").await,
    }
}

async fn write_http(
    w: &mut tokio::net::tcp::OwnedWriteHalf,
    status: u16,
    body: &str,
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        502 => "Bad Gateway",
        _ => "Error",
    };
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    w.write_all(resp.as_bytes()).await?;
    w.shutdown().await
}

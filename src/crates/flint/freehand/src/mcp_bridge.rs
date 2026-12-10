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
    #[cfg(test)]
    port: u16,
    #[cfg(test)]
    token: String,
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
            #[cfg(test)]
            port,
            #[cfg(test)]
            token,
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
    // POSIX / Git Bash executable script (`flint-mcp`).
    // Always stream the JSON payload via stdin (`--data-binary @-`) rather than argv:
    // on Windows Git Bash, `/mingw64/bin/curl` is a native Win32 binary whose narrow `argv`
    // converts UTF-16 to the system ANSI code page (e.g. CP936/GBK), corrupting CJK UTF-8
    // before it ever reaches the loopback bridge. Stdin pipes preserve exact UTF-8 bytes
    // and also avoid `@`-file expansion and OS argv length limits.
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
  printf '{{\"server\":\"%s\",\"tool\":\"%s\"}}' \"$SERVER\" \"$TOOL\" | curl --noproxy '*' -sS --fail-with-body -H \"Authorization: Bearer {token}\" -H \"Content-Type: application/json; charset=utf-8\" -X POST --data-binary @- \"$URL\"\n\
elif [[ \"$OP\" == \"call\" ]]; then\n\
  TOOL=\"${{3:-}}\"\n\
  if [[ -z \"$SERVER\" || -z \"$TOOL\" ]]; then\n\
    echo \"Usage: flint-mcp call <server> <tool> '<JSON arguments>'\" >&2\n\
    exit 2\n\
  fi\n\
  URL=\"http://127.0.0.1:{port}/call\"\n\
  if [[ $# -ge 4 && \"${{4}}\" == \"-\" ]]; then\n\
    curl --noproxy '*' -sS --fail-with-body -H \"Authorization: Bearer {token}\" -H \"Content-Type: application/json; charset=utf-8\" -H \"X-MCP-Server: $SERVER\" -H \"X-MCP-Tool: $TOOL\" -X POST --data-binary @- \"$URL\"\n\
  else\n\
    if [[ $# -ge 4 && -n \"${{4}}\" ]]; then\n\
      ARGS=\"$4\"\n\
    else\n\
      ARGS='{{}}'\n\
    fi\n\
    printf '%s' \"$ARGS\" | curl --noproxy '*' -sS --fail-with-body -H \"Authorization: Bearer {token}\" -H \"Content-Type: application/json; charset=utf-8\" -H \"X-MCP-Server: $SERVER\" -H \"X-MCP-Tool: $TOOL\" -X POST --data-binary @- \"$URL\"\n\
  fi\n\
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

    // Windows PowerShell (`flint-mcp.ps1`) + cmd.exe (`flint-mcp.cmd`) shims.
    // PowerShell resolves `.ps1` ahead of `.cmd` and passes Unicode arguments verbatim without
    // cmd.exe ANSI code-page conversion or quote stripping; `flint-mcp.cmd` delegates directly
    // to `flint-mcp.ps1` via Unicode `powershell.exe -File` (bypassing `curl.exe` narrow argv).
    #[cfg(windows)]
    {
        let ps1_path = bin_dir.join("flint-mcp.ps1");
        let ps1_body = format!(
            "param(\r\n\
  [string]$Op = '',\r\n\
  [string]$Server = '',\r\n\
  [string]$Tool = '',\r\n\
  [string]$ArgsJson = '',\r\n\
  [switch]$FromCmd\r\n\
)\r\n\
$ErrorActionPreference = 'Stop'\r\n\
if ($FromCmd) {{\r\n\
  $raw = [string]$env:FLINT_MCP_BATCH_ARG\r\n\
  if ($raw.Length -ge 2 -and $raw[0] -eq [char]34 -and $raw[-1] -eq [char]34) {{\r\n\
    $inner = $raw.Substring(1, $raw.Length - 2)\r\n\
    $ArgsJson = [regex]::Replace($inner, '(\\\\*)(\\x22\\x22|\\x22)', {{ param($m) ('\\' * ($m.Groups[1].Length -shr 1)) + [char]34 }})\r\n\
  }} else {{ $ArgsJson = $raw }}\r\n\
}}\r\n\
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)\r\n\
try {{ [Console]::OutputEncoding = $utf8NoBom }} catch {{}}\r\n\
$OutputEncoding = $utf8NoBom\r\n\
\r\n\
function Invoke-FlintMcpRequest([string]$Url, [string]$BodyText, [hashtable]$ExtraHeaders) {{\r\n\
  $req = [System.Net.HttpWebRequest][System.Net.WebRequest]::Create($Url)\r\n\
  $req.Method = 'POST'\r\n\
  $req.Proxy = $null\r\n\
  $req.ContentType = 'application/json; charset=utf-8'\r\n\
  $req.Headers.Add('Authorization', 'Bearer {token}')\r\n\
  foreach ($k in $ExtraHeaders.Keys) {{\r\n\
    $req.Headers.Add($k, [string]$ExtraHeaders[$k])\r\n\
  }}\r\n\
  $bytes = $utf8NoBom.GetBytes($BodyText)\r\n\
  $req.ContentLength = $bytes.Length\r\n\
  $reqStream = $req.GetRequestStream()\r\n\
  try {{\r\n\
    $reqStream.Write($bytes, 0, $bytes.Length)\r\n\
  }} finally {{\r\n\
    $reqStream.Dispose()\r\n\
  }}\r\n\
  try {{\r\n\
    $resp = $req.GetResponse()\r\n\
    try {{\r\n\
      $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), $utf8NoBom)\r\n\
      try {{\r\n\
        $text = $reader.ReadToEnd()\r\n\
      }} finally {{\r\n\
        $reader.Dispose()\r\n\
      }}\r\n\
      if ($text.Length -gt 0) {{\r\n\
        Write-Output ($text.TrimEnd([char[]]@([char]13, [char]10)))\r\n\
      }}\r\n\
      exit 0\r\n\
    }} finally {{\r\n\
      $resp.Dispose()\r\n\
    }}\r\n\
  }} catch [System.Net.WebException] {{\r\n\
    $errText = $_.Exception.Message\r\n\
    if ($_.Exception.Response -ne $null) {{\r\n\
      try {{\r\n\
        $errReader = New-Object System.IO.StreamReader($_.Exception.Response.GetResponseStream(), $utf8NoBom)\r\n\
        try {{\r\n\
          $bodyErr = $errReader.ReadToEnd()\r\n\
          if ($bodyErr.Length -gt 0) {{ $errText = $bodyErr }}\r\n\
        }} finally {{\r\n\
          $errReader.Dispose()\r\n\
        }}\r\n\
      }} catch {{}}\r\n\
    }}\r\n\
    [Console]::Error.Write($errText)\r\n\
    if (-not $errText.EndsWith(\"`n\")) {{ [Console]::Error.Write(\"`n\") }}\r\n\
    exit 1\r\n\
  }}\r\n\
}}\r\n\
\r\n\
$opLower = $Op.ToLowerInvariant()\r\n\
if ($opLower -eq 'tools') {{\r\n\
  if ([string]::IsNullOrEmpty($Server)) {{\r\n\
    [Console]::Error.WriteLine('Usage: flint-mcp tools <server> [tool]')\r\n\
    exit 2\r\n\
  }}\r\n\
  $payload = @{{ server = $Server; tool = $Tool }} | ConvertTo-Json -Compress\r\n\
  Invoke-FlintMcpRequest -Url 'http://127.0.0.1:{port}/tools' -BodyText $payload -ExtraHeaders @{{}}\r\n\
}} elseif ($opLower -eq 'call') {{\r\n\
  if ([string]::IsNullOrEmpty($Server) -or [string]::IsNullOrEmpty($Tool)) {{\r\n\
    [Console]::Error.WriteLine(\"Usage: flint-mcp call <server> <tool> '<JSON arguments>'\")\r\n\
    exit 2\r\n\
  }}\r\n\
  if ($ArgsJson -eq '-') {{\r\n\
    $inReader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8NoBom)\r\n\
    try {{ $body = $inReader.ReadToEnd() }} finally {{ $inReader.Dispose() }}\r\n\
    if ([string]::IsNullOrWhiteSpace($body)) {{ $body = '{{}}' }}\r\n\
  }} elseif ([string]::IsNullOrEmpty($ArgsJson)) {{\r\n\
    $body = '{{}}'\r\n\
  }} else {{\r\n\
    $body = $ArgsJson\r\n\
  }}\r\n\
  Invoke-FlintMcpRequest -Url 'http://127.0.0.1:{port}/call' -BodyText $body -ExtraHeaders @{{ 'X-MCP-Server' = $Server; 'X-MCP-Tool' = $Tool }}\r\n\
}} else {{\r\n\
  [Console]::Error.WriteLine(\"Usage: flint-mcp tools <server> [tool] | flint-mcp call <server> <tool> '<JSON>'\")\r\n\
  exit 2\r\n\
}}\r\n"
        );
        fs::write(&ps1_path, ps1_body)?;

        let cmd_path = bin_dir.join("flint-mcp.cmd");
        // Batch arguments use doubled quotes; powershell.exe -File parses the command
        // line again using different rules. Keep the JSON quoted in a scoped Unicode
        // environment variable instead of interpolating it into another command.
        let cmd_body = "@echo off\r\n\
setlocal DisableDelayedExpansion\r\n\
set FLINT_MCP_BATCH_ARG=%4\r\n\
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"%~dp0flint-mcp.ps1\" %1 %2 %3 -FromCmd\r\n\
exit /b %ERRORLEVEL%\r\n";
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
    let body_str = match String::from_utf8(body) {
        Ok(s) => s,
        Err(err) => {
            return write_http(
                &mut write_half,
                400,
                &format!(
                    "invalid UTF-8 request body (byte offset {}): MCP JSON arguments must be encoded as valid UTF-8\n",
                    err.utf8_error().valid_up_to()
                ),
            )
            .await;
        }
    };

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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;
    use tokio::net::TcpStream;

    /// Minimal HTTP MCP server capturing every `tools/call` arguments object verbatim.
    async fn spawn_capturing_mcp_server() -> (String, Arc<Mutex<Vec<Value>>>, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let captured: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let call_count = Arc::new(AtomicUsize::new(0));
        let captured_bg = Arc::clone(&captured);
        let count_bg = Arc::clone(&call_count);

        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let captured = Arc::clone(&captured_bg);
                let count = Arc::clone(&count_bg);
                tokio::spawn(async move {
                    let (r, mut w) = stream.into_split();
                    let mut reader = BufReader::new(r);
                    let mut req_line = String::new();
                    if reader.read_line(&mut req_line).await.unwrap_or(0) == 0 {
                        return;
                    }
                    let mut content_length = 0usize;
                    loop {
                        let mut line = String::new();
                        if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                            break;
                        }
                        let t = line.trim_end_matches(['\r', '\n']);
                        if t.is_empty() {
                            break;
                        }
                        if let Some((k, v)) = t.split_once(':') {
                            if k.trim().eq_ignore_ascii_case("content-length") {
                                content_length = v.trim().parse().unwrap_or(0);
                            }
                        }
                    }
                    let mut body = vec![0u8; content_length];
                    if content_length > 0 && reader.read_exact(&mut body).await.is_err() {
                        return;
                    }
                    let req: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                    let id = req.get("id").cloned().unwrap_or(Value::Null);
                    let method = req.get("method").and_then(Value::as_str).unwrap_or("");
                    let resp = match method {
                        "initialize" => json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "protocolVersion": crate::mcp_cli::MCP_PROTOCOL_VERSION,
                                "capabilities": { "tools": {} },
                                "serverInfo": { "name": "mock-utf8", "version": "1.0" }
                            }
                        }),
                        "notifications/initialized" => {
                            let http = "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                            let _ = w.write_all(http.as_bytes()).await;
                            let _ = w.shutdown().await;
                            return;
                        }
                        "tools/list" => json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "tools": [{
                                    "name": "echo_utf8",
                                    "description": "Echo UTF-8 JSON arguments",
                                    "inputSchema": { "type": "object" }
                                }]
                            }
                        }),
                        "tools/call" => {
                            count.fetch_add(1, Ordering::SeqCst);
                            let args = req["params"]["arguments"].clone();
                            captured.lock().unwrap().push(args.clone());
                            let rendered = serde_json::to_string(&args).unwrap_or_default();
                            json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "content": [{ "type": "text", "text": format!("ECHO:{rendered}") }]
                                }
                            })
                        }
                        _ => json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": { "code": -32601, "message": "unknown" }
                        }),
                    };
                    let payload = serde_json::to_string(&resp).unwrap();
                    let http = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        payload.len(),
                        payload
                    );
                    let _ = w.write_all(http.as_bytes()).await;
                    let _ = w.shutdown().await;
                });
            }
        });

        (format!("http://127.0.0.1:{port}/mcp"), captured, call_count)
    }

    async fn post_raw(port: u16, token: &str, path: &str, extra_headers: &str, body: &[u8]) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let header = format!(
            "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        stream.write_all(header.as_bytes()).await.unwrap();
        stream.write_all(body).await.unwrap();
        stream.flush().await.unwrap();
        let mut resp = Vec::new();
        stream.read_to_end(&mut resp).await.unwrap();
        String::from_utf8_lossy(&resp).into_owned()
    }

    #[tokio::test]
    async fn rejects_invalid_utf8_gbk_body_with_400_instead_of_silently_replacing() {
        let (mcp_url, captured, call_count) = spawn_capturing_mcp_server().await;
        let tmp = tempfile::tempdir().unwrap();
        let mut servers = HashMap::new();
        servers.insert(
            "demo".to_string(),
            McpServerSpec {
                url: Some(mcp_url),
                ..Default::default()
            },
        );
        let bridge = SessionMcpBridge::start(tmp.path(), servers)
            .await
            .unwrap()
            .expect("bridge started");

        // Exact GBK (CP936) bytes for `{"title":"中文测试"}`: 0xD6 0xD0 0xCE 0xC4 0xB2 0xE2 0xCA 0xD4
        let gbk_body: &[u8] = b"{\"title\":\"\xd6\xd0\xce\xc4\xb2\xe2\xca\xd4\"}";

        let call_resp = post_raw(
            bridge.port,
            &bridge.token,
            "/call",
            "X-MCP-Server: demo\r\nX-MCP-Tool: echo_utf8\r\n",
            gbk_body,
        )
        .await;
        assert!(
            call_resp.starts_with("HTTP/1.1 400 Bad Request"),
            "expected HTTP 400 for GBK /call body, got: {call_resp}"
        );
        assert!(
            call_resp.contains("invalid UTF-8"),
            "expected clear invalid UTF-8 diagnostic, got: {call_resp}"
        );
        assert_eq!(
            call_count.load(Ordering::SeqCst),
            0,
            "invalid UTF-8 payload must never be forwarded to MCP server"
        );
        assert!(captured.lock().unwrap().is_empty());

        let tools_resp = post_raw(bridge.port, &bridge.token, "/tools", "", gbk_body).await;
        assert!(
            tools_resp.starts_with("HTTP/1.1 400 Bad Request"),
            "expected HTTP 400 for GBK /tools body, got: {tools_resp}"
        );
        assert!(tools_resp.contains("invalid UTF-8"));
    }

    #[tokio::test]
    async fn roundtrips_utf8_chinese_quotes_newlines_and_special_chars_via_shims() {
        let (mcp_url, captured, _) = spawn_capturing_mcp_server().await;
        let tmp = tempfile::tempdir().unwrap();
        let mut servers = HashMap::new();
        servers.insert(
            "demo".to_string(),
            McpServerSpec {
                url: Some(mcp_url),
                ..Default::default()
            },
        );
        let bridge = SessionMcpBridge::start(tmp.path(), servers)
            .await
            .unwrap()
            .expect("bridge started");

        let expected = json!({
            "title": "中文派发测试：修复乱码",
            "quote": "包含\"双引号\"与'单引号'",
            "multiline": "第一行\n第二行\t缩进",
            "special": "!@#%&|^<>()_+-=🐾"
        });
        let expected_json = serde_json::to_string(&expected).unwrap();

        let mut env: HashMap<String, String> = std::env::vars().collect();
        let path_key = env
            .keys()
            .find(|k| k.eq_ignore_ascii_case("PATH"))
            .cloned()
            .unwrap_or_else(|| "PATH".to_string());
        let mut paths = vec![bridge.bin_dir().to_path_buf()];
        if let Some(cur) = env.get(&path_key) {
            paths.extend(std::env::split_paths(cur));
        }
        env.insert(
            path_key,
            std::env::join_paths(paths)
                .unwrap()
                .to_string_lossy()
                .into_owned(),
        );

        // 1. Test POSIX `.bin/flint-mcp` via Bash (Git Bash on Windows, bash on Unix).
        let shell = crate::shell::detect_shell(None);
        if shell.flavor == crate::shell::ShellFlavor::Bash {
            // Single-quote the JSON for bash, escaping embedded single quotes as `'\''`.
            let bash_quoted = format!("'{}'", expected_json.replace('\'', "'\\''"));
            let cmd = format!("flint-mcp call demo echo_utf8 {bash_quoted}");
            let out = crate::shell::run_shell_command(crate::shell::ShellRunRequest {
                command: &cmd,
                workdir: tmp.path(),
                outfile: &tmp.path().join("bash-utf8.txt"),
                timeout_s: 15,
                max_output_chars: 10_000,
                shell: &shell,
                env: env.clone(),
                cancel: CancellationToken::new(),
            })
            .await
            .unwrap();
            assert_eq!(out.exit_code, 0, "bash shim failed: {}", out.formatted_output);
            assert!(
                !out.formatted_output.contains('\u{FFFD}'),
                "bash shim output contained U+FFFD: {}",
                out.formatted_output
            );
            assert!(
                out.formatted_output.contains("中文派发测试：修复乱码"),
                "bash shim output missing Chinese: {}",
                out.formatted_output
            );
            let last = captured.lock().unwrap().last().cloned().expect("captured bash call");
            assert_eq!(last, expected, "bash shim corrupted UTF-8 JSON arguments");
        }

        // 2. On Windows, ALSO test PowerShell (`flint-mcp.ps1`) and cmd.exe (`flint-mcp.cmd`).
        #[cfg(windows)]
        {
            let ps_shell = crate::shell::ResolvedShell {
                program: PathBuf::from("powershell.exe"),
                flavor: crate::shell::ShellFlavor::PowerShell,
                label: "Windows PowerShell".to_string(),
            };
            // Single-quote for PowerShell (escape `'` as `''`).
            let ps_quoted = format!("'{}'", expected_json.replace('\'', "''"));
            let ps_cmd = format!("flint-mcp call demo echo_utf8 {ps_quoted}");
            let ps_out = crate::shell::run_shell_command(crate::shell::ShellRunRequest {
                command: &ps_cmd,
                workdir: tmp.path(),
                outfile: &tmp.path().join("ps-utf8.txt"),
                timeout_s: 20,
                max_output_chars: 10_000,
                shell: &ps_shell,
                env: env.clone(),
                cancel: CancellationToken::new(),
            })
            .await
            .unwrap();
            assert_eq!(
                ps_out.exit_code, 0,
                "PowerShell shim failed: {}",
                ps_out.formatted_output
            );
            assert!(
                !ps_out.formatted_output.contains('\u{FFFD}'),
                "PowerShell shim output contained U+FFFD: {}",
                ps_out.formatted_output
            );
            assert!(
                ps_out.formatted_output.contains("中文派发测试：修复乱码"),
                "PowerShell shim output missing Chinese: {}",
                ps_out.formatted_output
            );
            let last_ps = captured
                .lock()
                .unwrap()
                .last()
                .cloned()
                .expect("captured PowerShell call");
            assert_eq!(last_ps, expected, "PowerShell shim corrupted UTF-8 JSON arguments");

            // Test `flint-mcp.cmd` invoked directly with a UTF-8 Chinese + special-char JSON arg.
            let cmd_expected = json!({
                "title": "CMD中文测试",
                "special": "!@#%&|^<>()_+-=🐾",
                "path": r#"C:\dir\file"#,
                "empty": "",
                "multiline": "第一行\n第二行",
                "quote": "带\"引号\"文本"
            });
            let cmd_json = serde_json::to_string(&cmd_expected).unwrap();
            let output = tokio::process::Command::new(bridge.bin_dir().join("flint-mcp.cmd"))
                .args(["call", "demo", "echo_utf8", &cmd_json])
                .output()
                .await
                .unwrap();
            let stdout = String::from_utf8(output.stdout).expect("cmd shim stdout must be UTF-8");
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(
                output.status.success(),
                "flint-mcp.cmd failed: status={:?} stdout={stdout} stderr={stderr}",
                output.status
            );
            assert!(
                !stdout.contains('\u{FFFD}'),
                "flint-mcp.cmd output contained U+FFFD: {stdout}"
            );
            assert!(
                stdout.contains("CMD中文测试"),
                "flint-mcp.cmd output missing Chinese: {stdout}"
            );
            let last_cmd = captured
                .lock()
                .unwrap()
                .last()
                .cloned()
                .expect("captured cmd.exe call");
            assert_eq!(
                last_cmd, cmd_expected,
                "flint-mcp.cmd corrupted UTF-8 JSON arguments"
            );
        }
    }
}

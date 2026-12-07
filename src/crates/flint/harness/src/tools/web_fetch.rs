//! Deferred `WebFetch` tool for reading public HTTP/HTTPS documents without bloating eager schema tokens.

use std::sync::OnceLock;

use async_trait::async_trait;
use regex::Regex;
use serde_json::{json, Value};

use flint_kernel::providers::build_http_client;
use flint_kernel::transcript::truncate_middle;
use flint_kernel::{
    KernelTool, PermissionIntent, ToolCtx, ToolError, ToolExposure, ToolOutput, ToolUpdateSink,
};

const MAX_FETCH_CHARS: usize = 32_000;

#[derive(Default)]
pub struct WebFetchTool;

fn strip_html(html: &str) -> String {
    static SCRIPT_RE: OnceLock<Regex> = OnceLock::new();
    static STYLE_RE: OnceLock<Regex> = OnceLock::new();
    static TAG_RE: OnceLock<Regex> = OnceLock::new();
    static WS_RE: OnceLock<Regex> = OnceLock::new();

    let script_re = SCRIPT_RE
        .get_or_init(|| Regex::new(r"(?is)<script[^>]*>.*?</script>").expect("valid regex"));
    let style_re = STYLE_RE
        .get_or_init(|| Regex::new(r"(?is)<style[^>]*>.*?</style>").expect("valid regex"));
    let tag_re = TAG_RE.get_or_init(|| Regex::new(r"<[^>]+>").expect("valid regex"));
    let ws_re = WS_RE.get_or_init(|| Regex::new(r"\n{3,}").expect("valid regex"));

    let s = script_re.replace_all(html, " ");
    let s = style_re.replace_all(&s, " ");
    let s = tag_re.replace_all(&s, "\n");
    let cleaned = s
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    ws_re.replace_all(&cleaned, "\n\n").into_owned()
}

#[async_trait]
impl KernelTool for WebFetchTool {
    fn name(&self) -> &str {
        "WebFetch"
    }

    fn description(&self) -> String {
        "Fetch a public HTTP/HTTPS URL and return readable text (HTML tags stripped, truncated safely).".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "url": { "type": "string", "description": "HTTP or HTTPS URL to fetch." },
                "max_chars": { "type": "integer", "minimum": 500, "maximum": 100000 }
            },
            "required": ["url"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let target = input
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        vec![PermissionIntent::Network { target }]
    }

    fn display_description(&self, input: &Value) -> String {
        let url = input.get("url").and_then(Value::as_str).unwrap_or("URL");
        format!("Fetch {url}")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let url = input
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
            .ok_or_else(|| ToolError::InvalidInput("WebFetch requires an http:// or https:// `url`".into()))?;
        let max_chars = input
            .get("max_chars")
            .and_then(Value::as_u64)
            .map(|v| (v as usize).clamp(500, 100_000))
            .unwrap_or(MAX_FETCH_CHARS);

        let client = build_http_client(
            ctx.config.skip_ssl_verify,
            30_000,
            url,
            ctx.config.http_proxy(),
        )
        .map_err(|e| ToolError::Execution(e.to_string()))?;

        let resp = tokio::select! {
            _ = ctx.cancel.cancelled() => return Err(ToolError::Cancelled),
            res = client.get(url).send() => res.map_err(|e| ToolError::Execution(e.to_string()))?,
        };
        let status = resp.status();
        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let raw = resp
            .text()
            .await
            .map_err(|e| ToolError::Execution(e.to_string()))?;

        if !status.is_success() {
            return Ok(ToolOutput::error(format!(
                "WebFetch {url}: HTTP {status}\n{}",
                truncate_middle(&raw, 2000, None)
            )));
        }

        let readable = if content_type.contains("html") || raw.trim_start().starts_with('<') {
            strip_html(&raw)
        } else {
            raw
        };
        let body = truncate_middle(&readable, max_chars, None);

        Ok(ToolOutput {
            content_for_llm: body,
            structured_result: Some(json!({
                "url": url,
                "status": status.as_u16(),
                "content_type": content_type,
            })),
            ..Default::default()
        })
    }
}

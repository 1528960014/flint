//! `WebFetch` tool for reading public HTTP/HTTPS documents with pure-code Readability extraction,
//! deterministic figure/image filtering, automatic PDF routing, and anti-bot/Wisp fallback hints.
//!
//! Because HTTP `GET` is strictly read-only and idempotent, transient network errors and retryable
//! upstream HTTP statuses (`408`, `429`, `500`, `502`, `503`, `504`) are retried up to
//! `MAX_TRANSIENT_RETRIES` times with bounded exponential backoff while respecting `ctx.cancel`.
//! Non-retryable `4xx` client/business errors (e.g. `400`, `401`, `403`, `404`) fail fast without
//! wasting retries or extra LLM turns.

use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::Duration;

use async_trait::async_trait;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use flint_kernel::providers::build_http_client;
use flint_kernel::transcript::truncate_middle;
use flint_kernel::{
    KernelTool, PermissionIntent, ToolCtx, ToolError, ToolExposure, ToolOutput, ToolUpdateSink,
};

use crate::tools::research_docs::extract_pdf_bytes;
use crate::tools::web_search::decode_html_entities;

const MAX_FETCH_CHARS: usize = 32_000;
const MAX_FETCH_BYTES: usize = 20 * 1024 * 1024;
const MAX_TRANSIENT_RETRIES: u32 = 2;
const BASE_RETRY_BACKOFF_MS: u64 = 350;
const MAX_RETRY_AFTER_MS: u64 = 2_500;
const MAX_FIGURES: usize = 12;
const USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 FlintResearch/1.2";

#[derive(Default)]
pub struct WebFetchTool;

/// Wrapper promoting `WebFetchTool` to `ToolExposure::Eager` for `ResearchPreset` and web scouts.
#[derive(Default)]
pub struct EagerWebFetchTool(pub WebFetchTool);

#[async_trait]
impl KernelTool for EagerWebFetchTool {
    fn name(&self) -> &str {
        self.0.name()
    }
    fn description(&self) -> String {
        self.0.description()
    }
    fn input_schema(&self) -> Value {
        self.0.input_schema()
    }
    fn exposure(&self) -> ToolExposure {
        ToolExposure::Eager
    }
    fn concurrency_safe(&self, input: &Value) -> bool {
        self.0.concurrency_safe(input)
    }
    fn permission_intents(&self, input: &Value, ctx: &ToolCtx) -> Vec<PermissionIntent> {
        self.0.permission_intents(input, ctx)
    }
    fn display_description(&self, input: &Value) -> String {
        self.0.display_description(input)
    }
    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        self.0.execute(input, ctx, on_update).await
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExtractedFigure {
    pub index: usize,
    pub src: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub alt: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub caption: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
}

/// Return `true` only for transient upstream/rate-limit HTTP statuses safe to retry on GET.
fn is_retryable_http_status(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 408 | 429 | 500 | 502 | 503 | 504)
}

fn is_search_results_page(url: &url::Url) -> bool {
    let host = url.host_str().unwrap_or("").trim_end_matches('.');
    let host = host.strip_prefix("www.").unwrap_or(host);
    let path = url.path().trim_end_matches('/');
    match host {
        "baidu.com" | "m.baidu.com" | "so.com" | "m.so.com" => path == "/s",
        "bing.com" | "cn.bing.com" => path == "/search",
        "html.duckduckgo.com" | "lite.duckduckgo.com" => true,
        "duckduckgo.com" => path.is_empty() && url.query_pairs().any(|(key, _)| key == "q"),
        "sogou.com" | "m.sogou.com" => path == "/web",
        "google.com" | "google.co.uk" | "google.com.hk" | "google.com.tw" | "google.co.jp"
        | "google.de" | "google.fr" | "google.ca" | "google.com.au" => path == "/search",
        _ => false,
    }
}

/// Return `true` for transient transport/connection errors (never TLS certificate or invalid URL errors).
fn is_retryable_reqwest_error(err: &reqwest::Error) -> bool {
    if err.is_builder() || err.is_redirect() {
        return false;
    }
    let msg = err.to_string().to_ascii_lowercase();
    if msg.contains("certificate") || msg.contains("invalid peer") || msg.contains("unknown issuer") {
        return false;
    }
    err.is_timeout()
        || err.is_connect()
        || err.is_body()
        || err.is_request()
        || msg.contains("connection reset")
        || msg.contains("broken pipe")
        || msg.contains("unexpected eof")
        || msg.contains("temporarily unavailable")
}

/// Bounded exponential backoff delay for retry attempt `attempt` (0-based), honoring a short
/// numeric `Retry-After` header when present and capping to `MAX_RETRY_AFTER_MS`.
fn retry_backoff_duration(attempt: u32, retry_after_secs: Option<u64>) -> Duration {
    let exp_ms = BASE_RETRY_BACKOFF_MS.saturating_mul(1u64 << attempt.min(4));
    let header_ms = retry_after_secs.map(|s| s.saturating_mul(1_000));
    Duration::from_millis(
        header_ms
            .unwrap_or(exp_ms)
            .max(exp_ms)
            .min(MAX_RETRY_AFTER_MS),
    )
}

async fn sleep_cancelable(
    delay: Duration,
    cancel: &tokio_util::sync::CancellationToken,
) -> Result<(), ToolError> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(ToolError::Cancelled),
        _ = tokio::time::sleep(delay) => Ok(()),
    }
}

fn resolve_url(base_url: &str, raw: &str) -> Option<String> {
    let decoded = decode_html_entities(raw.trim());
    if decoded.is_empty()
        || decoded.starts_with("javascript:")
        || decoded.starts_with("mailto:")
        || decoded.starts_with("data:")
        || decoded.starts_with('#')
    {
        return None;
    }
    if decoded.starts_with("http://") || decoded.starts_with("https://") {
        return Some(decoded);
    }
    url::Url::parse(base_url)
        .ok()
        .and_then(|base| base.join(&decoded).ok())
        .map(|u| u.to_string())
}

fn extract_attr(tag: &str, name: &str) -> Option<String> {
    let pat = format!(r#"(?is)\b{name}\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))"#);
    let re = Regex::new(&pat).ok()?;
    let caps = re.captures(tag)?;
    let raw = caps
        .get(1)
        .or_else(|| caps.get(2))
        .or_else(|| caps.get(3))?
        .as_str();
    let trimmed = decode_html_entities(raw).trim().to_string();
    (!trimmed.is_empty()).then_some(trimmed)
}

fn is_junk_image(src: &str, alt: &str, width: Option<u32>, height: Option<u32>) -> bool {
    let lower_src = src.to_ascii_lowercase();
    let lower_alt = alt.to_ascii_lowercase();
    if lower_src.starts_with("data:")
        || lower_src.ends_with(".ico")
        || lower_src.contains(".svg")
        || lower_src.contains("pixel")
        || lower_src.contains("spacer")
        || lower_src.contains("tracking")
        || lower_src.contains("doubleclick")
        || lower_src.contains("gravatar")
        || lower_src.contains("/avatar")
        || lower_src.contains("/emoji")
        || lower_src.contains("/favicon")
        || lower_src.contains("badge")
        || lower_src.contains("logo")
        || lower_src.contains("sprite")
    {
        return true;
    }
    if matches!(
        lower_alt.as_str(),
        "logo" | "icon" | "avatar" | "spacer" | "ad" | "advertisement"
    ) {
        return true;
    }
    if width.is_some_and(|w| w < 120) || height.is_some_and(|h| h < 120) {
        return true;
    }
    false
}

pub(crate) fn extract_filtered_figures(html: &str, base_url: &str) -> Vec<ExtractedFigure> {
    static FIGURE_RE: OnceLock<Regex> = OnceLock::new();
    static CAPTION_RE: OnceLock<Regex> = OnceLock::new();
    static IMG_RE: OnceLock<Regex> = OnceLock::new();
    static TAG_RE: OnceLock<Regex> = OnceLock::new();

    let figure_re = FIGURE_RE
        .get_or_init(|| Regex::new(r"(?is)<figure\b[^>]*>(.*?)</figure>").expect("figure regex"));
    let caption_re = CAPTION_RE.get_or_init(|| {
        Regex::new(r"(?is)<figcaption\b[^>]*>(.*?)</figcaption>").expect("figcaption regex")
    });
    let img_re = IMG_RE.get_or_init(|| Regex::new(r"(?is)<img\b[^>]*>").expect("img regex"));
    let tag_re = TAG_RE.get_or_init(|| Regex::new(r"<[^>]+>").expect("tag regex"));

    let mut seen = HashSet::new();
    let mut figures = Vec::new();

    let mut push_img = |img_tag: &str, caption: String| {
        if figures.len() >= MAX_FIGURES {
            return;
        }
        let raw_src = extract_attr(img_tag, "src")
            .or_else(|| extract_attr(img_tag, "data-src"))
            .or_else(|| extract_attr(img_tag, "data-original"));
        let Some(raw_src) = raw_src else {
            return;
        };
        let Some(src) = resolve_url(base_url, &raw_src) else {
            return;
        };
        if !seen.insert(src.clone()) {
            return;
        }
        let alt = extract_attr(img_tag, "alt").unwrap_or_default();
        let width = extract_attr(img_tag, "width").and_then(|s| s.parse::<u32>().ok());
        let height = extract_attr(img_tag, "height").and_then(|s| s.parse::<u32>().ok());
        if is_junk_image(&src, &alt, width, height) {
            return;
        }
        // Keep images that have a caption, meaningful alt text, or explicit large dimensions.
        let has_signal = !caption.is_empty()
            || alt.chars().count() >= 6
            || width.is_some_and(|w| w >= 240)
            || height.is_some_and(|h| h >= 180);
        if !has_signal {
            return;
        }
        figures.push(ExtractedFigure {
            index: figures.len() + 1,
            src,
            alt,
            caption,
            width,
            height,
        });
    };

    // 1. Prioritize explicit <figure> blocks with <figcaption>.
    for cap in figure_re.captures_iter(html) {
        let inner = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        let caption = caption_re
            .captures(inner)
            .and_then(|c| c.get(1))
            .map(|m| {
                decode_html_entities(&tag_re.replace_all(m.as_str(), " "))
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .unwrap_or_default();
        for img in img_re.find_iter(inner) {
            push_img(img.as_str(), caption.clone());
        }
    }

    // 2. Scan remaining standalone <img> tags in main content.
    for img in img_re.find_iter(html) {
        push_img(img.as_str(), String::new());
    }

    figures
}

pub(crate) struct ReadablePage {
    pub title: Option<String>,
    pub description: Option<String>,
    pub markdown: String,
    pub figures: Vec<ExtractedFigure>,
    pub looks_like_js_shell: bool,
}

fn select_main_region(html: &str) -> &str {
    static ARTICLE_RE: OnceLock<Regex> = OnceLock::new();
    static MAIN_RE: OnceLock<Regex> = OnceLock::new();
    static BODY_RE: OnceLock<Regex> = OnceLock::new();

    let article_re = ARTICLE_RE
        .get_or_init(|| Regex::new(r"(?is)<article\b[^>]*>(.*?)</article>").expect("article re"));
    let main_re =
        MAIN_RE.get_or_init(|| Regex::new(r"(?is)<main\b[^>]*>(.*?)</main>").expect("main re"));
    let body_re =
        BODY_RE.get_or_init(|| Regex::new(r"(?is)<body\b[^>]*>(.*?)</body>").expect("body re"));

    if let Some(m) = article_re.captures(html).and_then(|c| c.get(1)) {
        if m.as_str().len() >= 200 {
            return m.as_str();
        }
    }
    if let Some(m) = main_re.captures(html).and_then(|c| c.get(1)) {
        if m.as_str().len() >= 200 {
            return m.as_str();
        }
    }
    if let Some(m) = body_re.captures(html).and_then(|c| c.get(1)) {
        return m.as_str();
    }
    html
}

fn strip_boilerplate_blocks(html: &str) -> String {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    let pats = PATTERNS.get_or_init(|| {
        [
            "script", "style", "noscript", "svg", "iframe", "nav", "footer", "aside", "form",
            "button",
        ]
        .iter()
        .map(|tag| {
            Regex::new(&format!(r"(?is)<{tag}\b[^>]*>.*?</{tag}>")).expect("boilerplate tag re")
        })
        .collect()
    });
    let mut cur = html.to_string();
    for re in pats {
        if re.is_match(&cur) {
            cur = re.replace_all(&cur, "\n").into_owned();
        }
    }
    cur
}

/// Pure-code Readability-style HTML -> clean Markdown + filtered figures extractor.
pub(crate) fn extract_readable_html(html: &str, base_url: &str) -> ReadablePage {
    static TITLE_RE: OnceLock<Regex> = OnceLock::new();
    static META_DESC_RE: OnceLock<Regex> = OnceLock::new();
    static COMMENT_RE: OnceLock<Regex> = OnceLock::new();
    static HEADING_RE: OnceLock<Regex> = OnceLock::new();
    static LINK_RE: OnceLock<Regex> = OnceLock::new();
    static LI_RE: OnceLock<Regex> = OnceLock::new();
    static PRE_RE: OnceLock<Regex> = OnceLock::new();
    static BLOCK_RE: OnceLock<Regex> = OnceLock::new();
    static TAG_RE: OnceLock<Regex> = OnceLock::new();
    static WS_RE: OnceLock<Regex> = OnceLock::new();

    let title_re =
        TITLE_RE.get_or_init(|| Regex::new(r"(?is)<title[^>]*>(.*?)</title>").expect("title re"));
    let meta_desc_re = META_DESC_RE.get_or_init(|| {
        Regex::new(r#"(?is)<meta\b[^>]*name\s*=\s*["']description["'][^>]*>"#).expect("meta re")
    });
    let comment_re =
        COMMENT_RE.get_or_init(|| Regex::new(r"(?is)<!--.*?-->").expect("comment re"));
    let heading_re = HEADING_RE.get_or_init(|| {
        Regex::new(r"(?is)<h([1-6])\b[^>]*>(.*?)</h[1-6]>").expect("heading re")
    });
    let link_re = LINK_RE
        .get_or_init(|| Regex::new(r#"(?is)<a\b([^>]*)>(.*?)</a>"#).expect("link re"));
    let li_re = LI_RE.get_or_init(|| Regex::new(r"(?is)<li\b[^>]*>(.*?)</li>").expect("li re"));
    let pre_re =
        PRE_RE.get_or_init(|| Regex::new(r"(?is)<pre\b[^>]*>(.*?)</pre>").expect("pre re"));
    let block_re = BLOCK_RE.get_or_init(|| {
        Regex::new(r"(?is)</?(?:p|div|section|br|tr|table|blockquote|hr|ul|ol|dt|dd)\b[^>]*>")
            .expect("block re")
    });
    let tag_re = TAG_RE.get_or_init(|| Regex::new(r"<[^>]+>").expect("tag re"));
    let ws_re = WS_RE.get_or_init(|| Regex::new(r"\n{3,}").expect("ws re"));

    let title = title_re
        .captures(html)
        .and_then(|c| c.get(1))
        .map(|m| decode_html_entities(&tag_re.replace_all(m.as_str(), " ")).trim().to_string())
        .filter(|s| !s.is_empty());
    let description = meta_desc_re
        .find(html)
        .and_then(|m| extract_attr(m.as_str(), "content"))
        .filter(|s| !s.is_empty());

    let region = select_main_region(html);
    let figures = extract_filtered_figures(region, base_url);

    let s = comment_re.replace_all(region, " ");
    let s = strip_boilerplate_blocks(&s);
    let s = pre_re.replace_all(&s, |caps: &regex::Captures<'_>| {
        let inner = decode_html_entities(&tag_re.replace_all(&caps[1], ""));
        format!("\n```\n{}\n```\n", inner.trim())
    });
    let s = heading_re.replace_all(&s, |caps: &regex::Captures<'_>| {
        let level: usize = caps[1].parse().unwrap_or(2).clamp(1, 4);
        let text = decode_html_entities(&tag_re.replace_all(&caps[2], " "))
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if text.is_empty() {
            String::new()
        } else {
            format!("\n{} {text}\n", "#".repeat(level))
        }
    });
    let s = link_re.replace_all(&s, |caps: &regex::Captures<'_>| {
        let attrs = &caps[1];
        let text = decode_html_entities(&tag_re.replace_all(&caps[2], " "))
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if text.is_empty() {
            return String::new();
        }
        if let Some(href) = extract_attr(attrs, "href").and_then(|h| resolve_url(base_url, &h)) {
            format!("[{text}]({href})")
        } else {
            text
        }
    });
    let s = li_re.replace_all(&s, |caps: &regex::Captures<'_>| {
        let text = decode_html_entities(&tag_re.replace_all(&caps[1], " "))
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if text.is_empty() {
            String::new()
        } else {
            format!("\n- {text}")
        }
    });
    let s = block_re.replace_all(&s, "\n");
    let s = tag_re.replace_all(&s, "");
    let decoded = decode_html_entities(&s);

    let cleaned = decoded
        .lines()
        .map(str::trim_end)
        .map(|l| if l.trim().is_empty() { "" } else { l.trim_start() })
        .collect::<Vec<_>>()
        .join("\n");
    let body = ws_re.replace_all(cleaned.trim(), "\n\n").into_owned();

    let has_scripts = html.to_ascii_lowercase().contains("<script");
    let looks_like_js_shell = has_scripts && body.chars().count() < 180 && html.len() > 1_200;

    let mut out = String::new();
    if let Some(t) = &title {
        if !body.starts_with(&format!("# {t}")) {
            out.push_str(&format!("# {t}\n"));
        }
    }
    if let Some(d) = &description {
        out.push_str(&format!("> {d}\n\n"));
    }
    out.push_str(&body);
    if !figures.is_empty() {
        out.push_str("\n\n---\nFiltered Content Figures (use `InspectImage` on demand to view):\n");
        for fig in &figures {
            let label = if !fig.caption.is_empty() {
                fig.caption.as_str()
            } else if !fig.alt.is_empty() {
                fig.alt.as_str()
            } else {
                "(no caption)"
            };
            out.push_str(&format!("- [Figure {}] {} — {}\n", fig.index, label, fig.src));
        }
    }

    ReadablePage {
        title,
        description,
        markdown: out.trim().to_string(),
        figures,
        looks_like_js_shell,
    }
}

fn looks_like_antibot_or_login(status: reqwest::StatusCode, body_preview: &str) -> bool {
    let lower = body_preview.to_ascii_lowercase();
    if matches!(status.as_u16(), 401 | 403 | 429 | 451) {
        return true;
    }
    lower.contains("cf-browser-verification")
        || lower.contains("just a moment...")
        || lower.contains("enable javascript and cookies to continue")
        || lower.contains("attention required! | cloudflare")
        || lower.contains("verify you are human")
        || lower.contains("access denied")
}

#[async_trait]
impl KernelTool for WebFetchTool {
    fn name(&self) -> &str {
        "WebFetch"
    }

    fn description(&self) -> String {
        "Fetch a public HTTP/HTTPS URL and extract clean Readability-style Markdown (headings, resolved links, filtered figures), auto-extracting PDFs with page numbers and flagging anti-bot/JS-only pages for Flint's Wisp browser fallback.".into()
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
        let parsed = url::Url::parse(url)
            .map_err(|_| ToolError::InvalidInput("WebFetch requires a valid HTTP(S) URL".into()))?;
        if is_search_results_page(&parsed) {
            return Err(ToolError::InvalidInput(
                "WebFetch does not fetch search engine results pages. Use WebSearch with a plain-text query, then WebFetch on a result URL.".into(),
            ));
        }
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

        let mut attempt = 0u32;
        let (status, content_type, raw_bytes, retries_used) = loop {
            if ctx.cancel.is_cancelled() {
                return Err(ToolError::Cancelled);
            }
            let send_res = tokio::select! {
                biased;
                _ = ctx.cancel.cancelled() => return Err(ToolError::Cancelled),
                res = client
                    .get(url)
                    .header(reqwest::header::USER_AGENT, USER_AGENT)
                    .header(reqwest::header::ACCEPT, "text/html,application/xhtml+xml,application/pdf,application/json,text/plain;q=0.9,*/*;q=0.8")
                    .send() => res,
            };
            let resp = match send_res {
                Ok(r) => r,
                Err(err) => {
                    if attempt < MAX_TRANSIENT_RETRIES && is_retryable_reqwest_error(&err) {
                        let delay = retry_backoff_duration(attempt, None);
                        attempt += 1;
                        sleep_cancelable(delay, &ctx.cancel).await?;
                        continue;
                    }
                    return Err(ToolError::Execution(err.to_string()));
                }
            };
            let status = resp.status();
            let retry_after_secs = resp
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<u64>().ok());
            let content_type = resp
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_ascii_lowercase();

            if is_retryable_http_status(status) && attempt < MAX_TRANSIENT_RETRIES {
                let delay = retry_backoff_duration(attempt, retry_after_secs);
                attempt += 1;
                sleep_cancelable(delay, &ctx.cancel).await?;
                continue;
            }

            let body_res = tokio::select! {
                biased;
                _ = ctx.cancel.cancelled() => return Err(ToolError::Cancelled),
                res = resp.bytes() => res,
            };
            match body_res {
                Ok(bytes) => {
                    if bytes.len() > MAX_FETCH_BYTES {
                        return Ok(ToolOutput::error(format!(
                            "WebFetch {url}: response exceeded {} MiB safety limit",
                            MAX_FETCH_BYTES / (1024 * 1024)
                        )));
                    }
                    break (status, content_type, bytes.to_vec(), attempt);
                }
                Err(err) => {
                    if attempt < MAX_TRANSIENT_RETRIES && is_retryable_reqwest_error(&err) {
                        let delay = retry_backoff_duration(attempt, None);
                        attempt += 1;
                        sleep_cancelable(delay, &ctx.cancel).await?;
                        continue;
                    }
                    return Err(ToolError::Execution(err.to_string()));
                }
            }
        };

        if !status.is_success() {
            let preview = String::from_utf8_lossy(&raw_bytes);
            let needs_browser = looks_like_antibot_or_login(status, &preview);
            let hint = if needs_browser {
                "\n[Wisp Fallback Hint] Target blocked plain HTTP or requires login/anti-bot clearance. Use Flint's built-in Wisp/Slipwing browser read-only tool (`workflow_read_url` if mounted) to inspect this URL."
            } else {
                ""
            };
            return Ok(ToolOutput {
                content_for_llm: format!(
                    "WebFetch {url}: HTTP {status}{hint}\n{}",
                    truncate_middle(&preview, 2000, None)
                ),
                structured_result: Some(json!({
                    "url": url,
                    "status": status.as_u16(),
                    "content_type": content_type,
                    "retries": retries_used,
                    "needs_browser": needs_browser,
                })),
                is_error: true,
                ..Default::default()
            });
        }

        // Auto-route PDF responses into pure-code page-preserving PDF extractor.
        if content_type.contains("application/pdf") || raw_bytes.starts_with(b"%PDF") {
            let bytes_clone = raw_bytes.clone();
            let pdf_res = tokio::task::spawn_blocking(move || {
                extract_pdf_bytes(&bytes_clone, None, false, max_chars)
            })
            .await
            .map_err(|e| ToolError::Execution(format!("PDF extraction task failed: {e}")))?;
            match pdf_res {
                Ok(report) => {
                    return Ok(ToolOutput {
                        content_for_llm: report.markdown,
                        structured_result: Some(json!({
                            "url": url,
                            "status": status.as_u16(),
                            "content_type": "application/pdf",
                            "retries": retries_used,
                            "pageCount": report.page_count,
                            "pagesExtracted": report.pages_extracted,
                            "pagesNeedingOcr": report.pages_needing_ocr,
                        })),
                        ..Default::default()
                    });
                }
                Err(err) => {
                    return Ok(ToolOutput::error(format!(
                        "WebFetch {url} returned PDF but extraction failed: {err}"
                    )));
                }
            }
        }

        let raw = String::from_utf8_lossy(&raw_bytes).into_owned();
        if content_type.contains("html") || raw.trim_start().starts_with('<') {
            let page = extract_readable_html(&raw, url);
            let antibot = looks_like_antibot_or_login(status, &raw);
            let needs_browser = antibot || page.looks_like_js_shell;
            let mut body = truncate_middle(&page.markdown, max_chars, None);
            if needs_browser {
                body.push_str(
                    "\n\n[Wisp Fallback Hint] Page appears JS-rendered or anti-bot protected. Use Flint's built-in Wisp/Slipwing read-only browser tool (`workflow_read_url` if mounted) to fetch the rendered DOM.",
                );
            }
            return Ok(ToolOutput {
                content_for_llm: body,
                structured_result: Some(json!({
                    "url": url,
                    "status": status.as_u16(),
                    "content_type": content_type,
                    "retries": retries_used,
                    "title": page.title,
                    "description": page.description,
                    "figures": page.figures,
                    "needs_browser": needs_browser,
                })),
                ..Default::default()
            });
        }

        let body = truncate_middle(&raw, max_chars, None);
        Ok(ToolOutput {
            content_for_llm: body,
            structured_result: Some(json!({
                "url": url,
                "status": status.as_u16(),
                "content_type": content_type,
                "retries": retries_used,
                "needs_browser": false,
            })),
            ..Default::default()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;
    use axum::routing::get;
    use axum::Router;
    use flint_kernel::{noop_update_sink, HostPorts, KernelConfig};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::net::TcpListener;
    use tokio_util::sync::CancellationToken;

    #[test]
    fn rejects_search_pages_without_rejecting_linked_content() {
        for input in [
            "https://www.baidu.com/s?wd=test",
            "https://cn.bing.com/search?q=test",
            "https://www.google.com/search?q=test",
            "https://html.duckduckgo.com/html/",
            "https://www.so.com/s?q=test",
            "https://www.sogou.com/web?query=test",
        ] {
            assert!(
                is_search_results_page(&url::Url::parse(input).unwrap()),
                "{input}"
            );
        }
        for input in [
            "https://news.google.com/articles/1",
            "https://www.baidu.com/link?url=article",
            "https://not-bing.com/search",
            "https://www.google.com/search-console",
        ] {
            assert!(
                !is_search_results_page(&url::Url::parse(input).unwrap()),
                "{input}"
            );
        }
    }

    fn make_ctx(dir: &std::path::Path, cancel: CancellationToken) -> ToolCtx {
        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.to_path_buf();
        ToolCtx {
            session_id: "sess-wf".into(),
            session_dir: dir.to_path_buf(),
            turn_id: "turn-1".into(),
            call_id: "call-1".into(),
            config: Arc::new(cfg),
            ports: HostPorts::local_default(dir),
            cancel,
        }
    }

    #[test]
    fn retryable_status_classification_and_backoff_bounds() {
        for code in [
            StatusCode::REQUEST_TIMEOUT,
            StatusCode::TOO_MANY_REQUESTS,
            StatusCode::INTERNAL_SERVER_ERROR,
            StatusCode::BAD_GATEWAY,
            StatusCode::SERVICE_UNAVAILABLE,
            StatusCode::GATEWAY_TIMEOUT,
        ] {
            assert!(is_retryable_http_status(code), "{code} should retry");
        }
        for code in [
            StatusCode::OK,
            StatusCode::BAD_REQUEST,
            StatusCode::UNAUTHORIZED,
            StatusCode::FORBIDDEN,
            StatusCode::NOT_FOUND,
            StatusCode::UNPROCESSABLE_ENTITY,
        ] {
            assert!(!is_retryable_http_status(code), "{code} must not retry");
        }
        assert_eq!(retry_backoff_duration(0, None), Duration::from_millis(350));
        assert_eq!(retry_backoff_duration(1, None), Duration::from_millis(700));
        assert_eq!(
            retry_backoff_duration(0, Some(60)),
            Duration::from_millis(MAX_RETRY_AFTER_MS)
        );
    }

    #[test]
    fn readability_extracts_article_links_and_filters_junk_images() {
        let html = r#"<html><head><title>Flint Engine Bench</title><meta name="description" content="Benchmark report"/></head>
        <body>
          <nav><a href="/home">Home</a><a href="/pricing">Pricing</a></nav>
          <article>
            <h1>Flint Engine Bench</h1>
            <p>Read the <a href="/docs/spec">full spec</a> for details.</p>
            <img src="/static/logo.png" alt="logo" width="32" height="32"/>
            <img src="/static/pixel.gif" width="1" height="1"/>
            <figure>
              <img src="/charts/latency.png" alt="Latency chart" width="800" height="450"/>
              <figcaption>Figure 1: P95 latency comparison across models</figcaption>
            </figure>
            <ul><li>Fast startup</li><li>Zero extra models</li></ul>
          </article>
          <footer>Copyright 2026</footer>
        </body></html>"#;

        let page = extract_readable_html(html, "https://flint.dev/blog/bench");
        assert_eq!(page.title.as_deref(), Some("Flint Engine Bench"));
        assert!(!page.markdown.contains("Pricing"), "nav should be stripped");
        assert!(!page.markdown.contains("Copyright 2026"), "footer should be stripped");
        assert!(page.markdown.contains("[full spec](https://flint.dev/docs/spec)"));
        assert!(page.markdown.contains("- Fast startup"));
        assert_eq!(page.figures.len(), 1);
        assert_eq!(page.figures[0].src, "https://flint.dev/charts/latency.png");
        assert!(page.figures[0].caption.contains("P95 latency"));
    }

    #[tokio::test]
    async fn retries_transient_503_and_429_then_succeeds() {
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_c = Arc::clone(&hits);
        let app = Router::new().route(
            "/flaky",
            get(move || {
                let hits = Arc::clone(&hits_c);
                async move {
                    match hits.fetch_add(1, Ordering::SeqCst) {
                        0 => (StatusCode::SERVICE_UNAVAILABLE, "upstream busy"),
                        1 => (StatusCode::TOO_MANY_REQUESTS, "slow down"),
                        _ => (StatusCode::OK, "<html><body><h1>Recovered!</h1></body></html>"),
                    }
                }
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = tempfile::tempdir().unwrap();
        let ctx = make_ctx(dir.path(), CancellationToken::new());
        let out = WebFetchTool
            .execute(
                json!({ "url": format!("http://{addr}/flaky") }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(!out.is_error);
        assert!(out.content_for_llm.contains("Recovered!"));
        assert_eq!(hits.load(Ordering::SeqCst), 3);
        assert_eq!(out.structured_result.unwrap()["retries"], 2);
    }

    #[tokio::test]
    async fn flags_403_antibot_for_wisp_fallback_without_retrying() {
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_c = Arc::clone(&hits);
        let app = Router::new().route(
            "/protected",
            get(move || {
                let hits = Arc::clone(&hits_c);
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    (StatusCode::FORBIDDEN, "Attention Required! | Cloudflare")
                }
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = tempfile::tempdir().unwrap();
        let ctx = make_ctx(dir.path(), CancellationToken::new());
        let out = WebFetchTool
            .execute(
                json!({ "url": format!("http://{addr}/protected") }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(out.is_error);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        assert_eq!(out.structured_result.unwrap()["needs_browser"], true);
        assert!(out.content_for_llm.contains("Wisp Fallback Hint"));
    }

    #[tokio::test]
    async fn never_retries_non_transient_404_client_error() {
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_c = Arc::clone(&hits);
        let app = Router::new().route(
            "/missing",
            get(move || {
                let hits = Arc::clone(&hits_c);
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    (StatusCode::NOT_FOUND, "not found")
                }
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = tempfile::tempdir().unwrap();
        let ctx = make_ctx(dir.path(), CancellationToken::new());
        let out = WebFetchTool
            .execute(
                json!({ "url": format!("http://{addr}/missing") }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(out.is_error);
        assert!(out.content_for_llm.contains("HTTP 404"));
        assert_eq!(hits.load(Ordering::SeqCst), 1, "404 must never be retried");
    }

    #[tokio::test]
    async fn cancels_immediately_during_retry_backoff() {
        let cancel = CancellationToken::new();
        let cancel_trigger = cancel.clone();
        let app = Router::new().route(
            "/always503",
            get(move || {
                let cancel_trigger = cancel_trigger.clone();
                async move {
                    cancel_trigger.cancel();
                    (StatusCode::SERVICE_UNAVAILABLE, "overloaded")
                }
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = tempfile::tempdir().unwrap();
        let ctx = make_ctx(dir.path(), cancel);
        let err = WebFetchTool
            .execute(
                json!({ "url": format!("http://{addr}/always503") }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap_err();
        assert!(matches!(err, ToolError::Cancelled), "got {err:?}");
    }
}

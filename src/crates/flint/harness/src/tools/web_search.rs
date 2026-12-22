//! Web retrieval with configurable providers and bounded, zero-key fallback.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

use futures_util::future::BoxFuture;
use tokio::sync::Semaphore;
use tokio::time::Instant;

use async_trait::async_trait;
use futures_util::future::join_all;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use flint_kernel::providers::build_http_client;
use flint_kernel::{
    KernelTool, PermissionIntent, ToolCtx, ToolError, ToolExposure, ToolOutput, ToolUpdateSink,
};

const DEFAULT_LIMIT: usize = 8;
const MAX_LIMIT: usize = 20;
const SEARCH_TIMEOUT_MS: u64 = 18_000;
const USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 FlintResearch/1.2";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SearchHit {
    pub title: String,
    pub url: String,
    pub snippet: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pdf_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<String>,
}

pub const WEB_SEARCH_RUNTIME_ID: &str = "flint.web_search_runtime";

/// Host-owned config resolver, inherited by children through an opaque ID. Keys
/// never become KernelConfig metadata, transcript fields, or tool output.
pub type WebSearchResolver = dyn Fn() -> BoxFuture<'static, WebSearchSettings> + Send + Sync;

#[derive(Default)]
pub struct WebSearchSettings {
    pub provider: String,
    pub api_key: Option<String>,
    pub endpoint: Option<String>,
    pub auth_mode: Option<String>,
    pub auth_header: Option<String>,
}

fn resolvers() -> &'static dashmap::DashMap<String, Weak<WebSearchResolver>> {
    static RESOLVERS: OnceLock<dashmap::DashMap<String, Weak<WebSearchResolver>>> = OnceLock::new();
    RESOLVERS.get_or_init(dashmap::DashMap::new)
}

pub struct WebSearchRuntime {
    id: String,
    _resolver: Arc<WebSearchResolver>,
}

impl WebSearchRuntime {
    pub fn new(resolver: Arc<WebSearchResolver>) -> Self {
        let id = uuid::Uuid::new_v4().to_string();
        resolvers().insert(id.clone(), Arc::downgrade(&resolver));
        Self {
            id,
            _resolver: resolver,
        }
    }

    pub fn attach(&self, config: &mut flint_kernel::KernelConfig) {
        config
            .metadata
            .insert(WEB_SEARCH_RUNTIME_ID.into(), self.id.clone());
    }
}

impl Drop for WebSearchRuntime {
    fn drop(&mut self) {
        resolvers().remove(&self.id);
    }
}

#[derive(Clone)]
pub(crate) struct SearchEndpoints {
    pub ddg_html: String,
    pub wikipedia_api: String,
    pub github_api: String,
    pub arxiv_api: String,
    pub external: Option<Arc<WebSearchSettings>>,
}

impl SearchEndpoints {
    async fn from_ctx(ctx: &ToolCtx) -> Self {
        let resolver = ctx
            .config
            .metadata
            .get(WEB_SEARCH_RUNTIME_ID)
            .and_then(|id| {
                resolvers()
                    .get(id)
                    .and_then(|entry| entry.value().upgrade())
            });
        let external = match resolver {
            Some(resolve) => Some(Arc::new(resolve().await)),
            None => legacy_settings(ctx).map(Arc::new),
        };
        Self {
            ddg_html: "https://html.duckduckgo.com/html/".into(),
            wikipedia_api: "https://en.wikipedia.org/w/api.php".into(),
            github_api: "https://api.github.com/search/repositories".into(),
            arxiv_api: "https://export.arxiv.org/api/query".into(),
            external,
        }
    }
}

fn legacy_settings(ctx: &ToolCtx) -> Option<WebSearchSettings> {
    let value = |key: &str| {
        ctx.config
            .metadata
            .get(key)
            .cloned()
            .or_else(|| std::env::var(key).ok())
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    let provider = value("FLINT_SEARCH_PROVIDER")
        .or_else(|| value("research_search_provider"))
        .or_else(|| value("SEARXNG_URL").map(|_| "searxng".into()))
        .or_else(|| value("TAVILY_API_KEY").map(|_| "tavily".into()))
        .or_else(|| value("EXA_API_KEY").map(|_| "exa_search_api".into()))?;
    let provider = provider.to_ascii_lowercase();
    let provider = if provider == "exa" {
        "exa_search_api"
    } else {
        &provider
    };
    Some(WebSearchSettings {
        provider: provider.into(),
        api_key: value("FLINT_SEARCH_API_KEY")
            .or_else(|| value("research_search_api_key"))
            .or_else(|| match provider {
                "tavily" => value("TAVILY_API_KEY"),
                "exa_search_api" => value("EXA_API_KEY"),
                _ => None,
            }),
        endpoint: value("FLINT_SEARCH_ENDPOINT")
            .or_else(|| value("research_search_endpoint"))
            .or_else(|| {
                if provider == "searxng" {
                    value("SEARXNG_URL")
                } else {
                    None
                }
            }),
        ..Default::default()
    })
}

#[derive(Default)]
pub struct WebSearchTool {
    eager: bool,
    endpoints_override: Option<SearchEndpoints>,
}

impl WebSearchTool {
    pub fn deferred() -> Self {
        Self {
            eager: false,
            endpoints_override: None,
        }
    }

    pub fn eager() -> Self {
        Self {
            eager: true,
            endpoints_override: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_endpoints(endpoints: SearchEndpoints) -> Self {
        Self {
            eager: true,
            endpoints_override: Some(endpoints),
        }
    }
}

pub(crate) fn decode_html_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        if let Some(semi) = after.find(';') {
            if semi <= 12 {
                let entity = &after[..semi];
                let decoded = match entity {
                    "amp" => Some("&".to_string()),
                    "lt" => Some("<".to_string()),
                    "gt" => Some(">".to_string()),
                    "quot" => Some("\"".to_string()),
                    "apos" | "#39" | "#x27" => Some("'".to_string()),
                    "nbsp" => Some(" ".to_string()),
                    "mdash" => Some("—".to_string()),
                    "ndash" => Some("–".to_string()),
                    "hellip" => Some("…".to_string()),
                    s if s.starts_with("#x") || s.starts_with("#X") => {
                        u32::from_str_radix(&s[2..], 16)
                            .ok()
                            .and_then(char::from_u32)
                            .map(|c| c.to_string())
                    }
                    s if s.starts_with('#') => s[1..]
                        .parse::<u32>()
                        .ok()
                        .and_then(char::from_u32)
                        .map(|c| c.to_string()),
                    _ => None,
                };
                if let Some(rep) = decoded {
                    out.push_str(&rep);
                    rest = &after[semi + 1..];
                    continue;
                }
            }
        }
        out.push('&');
        rest = after;
    }
    out.push_str(rest);
    out
}

fn strip_tags_inline(html: &str) -> String {
    static TAG_RE: OnceLock<Regex> = OnceLock::new();
    static WS_RE: OnceLock<Regex> = OnceLock::new();
    let tag_re = TAG_RE.get_or_init(|| Regex::new(r"<[^>]+>").expect("valid tag regex"));
    let ws_re = WS_RE.get_or_init(|| Regex::new(r"\s+").expect("valid ws regex"));
    let no_tags = tag_re.replace_all(html, " ");
    let decoded = decode_html_entities(&no_tags);
    ws_re.replace_all(decoded.trim(), " ").into_owned()
}

fn unwrap_ddg_redirect(href: &str) -> String {
    let decoded = decode_html_entities(href.trim());
    let candidate = if decoded.starts_with("//") {
        format!("https:{decoded}")
    } else {
        decoded
    };
    if let Ok(parsed) = url::Url::parse(&candidate) {
        if parsed
            .host_str()
            .is_some_and(|h| h.ends_with("duckduckgo.com"))
        {
            for (k, v) in parsed.query_pairs() {
                if k == "uddg" && (v.starts_with("http://") || v.starts_with("https://")) {
                    return v.into_owned();
                }
            }
        }
    }
    candidate
}

pub(crate) fn parse_duckduckgo_html(html: &str, limit: usize) -> Vec<SearchHit> {
    static LINK_RE: OnceLock<Regex> = OnceLock::new();
    static SNIPPET_RE: OnceLock<Regex> = OnceLock::new();

    // Matches DuckDuckGo HTML result anchors (`class="result__a" href="..."` in either attr order).
    let link_re = LINK_RE.get_or_init(|| {
        Regex::new(
            r#"(?is)<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>(.*?)</a>|<a[^>]*href="([^"]+)"[^>]*class="[^"]*result__a[^"]*"[^>]*>(.*?)</a>"#,
        )
        .expect("valid ddg link regex")
    });
    let snippet_re = SNIPPET_RE.get_or_init(|| {
        Regex::new(r#"(?is)<(?:a|div|span)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>(.*?)</(?:a|div|span)>"#)
            .expect("valid ddg snippet regex")
    });

    let matches: Vec<_> = link_re.captures_iter(html).collect();
    let mut hits = Vec::new();
    for (idx, cap) in matches.iter().enumerate() {
        if hits.len() >= limit {
            break;
        }
        let whole = cap.get(0).unwrap();
        let href = cap
            .get(1)
            .or_else(|| cap.get(3))
            .map(|m| m.as_str())
            .unwrap_or("");
        let title_raw = cap
            .get(2)
            .or_else(|| cap.get(4))
            .map(|m| m.as_str())
            .unwrap_or("");
        let url = unwrap_ddg_redirect(href);
        if !(url.starts_with("http://") || url.starts_with("https://")) {
            continue;
        }
        let title = strip_tags_inline(title_raw);
        if title.is_empty() {
            continue;
        }
        let end_window = matches
            .get(idx + 1)
            .and_then(|next| next.get(0))
            .map(|m| m.start())
            .unwrap_or(html.len())
            .min(whole.end().saturating_add(2500));
        let slice = &html[whole.end()..end_window];
        let snippet = snippet_re
            .captures(slice)
            .and_then(|c| c.get(1))
            .map(|m| strip_tags_inline(m.as_str()))
            .unwrap_or_default();
        hits.push(SearchHit {
            title,
            url,
            snippet,
            source: "web:ddg".to_string(),
            published: None,
            pdf_url: None,
            meta: None,
        });
    }
    hits
}

pub(crate) fn parse_wikipedia_json(body: &Value, limit: usize, lang: &str) -> Vec<SearchHit> {
    let mut hits = Vec::new();
    let Some(items) = body
        .get("query")
        .and_then(|q| q.get("search"))
        .and_then(Value::as_array)
    else {
        return hits;
    };
    for item in items.iter().take(limit) {
        let Some(title) = item.get("title").and_then(Value::as_str) else {
            continue;
        };
        let snippet = item
            .get("snippet")
            .and_then(Value::as_str)
            .map(strip_tags_inline)
            .unwrap_or_default();
        let underscored = title.replace(' ', "_");
        let slug = urlencoding::encode(&underscored);
        hits.push(SearchHit {
            title: title.to_string(),
            url: format!("https://{lang}.wikipedia.org/wiki/{slug}"),
            snippet,
            source: "web:wikipedia".to_string(),
            published: item
                .get("timestamp")
                .and_then(Value::as_str)
                .map(|s| s.chars().take(10).collect()),
            pdf_url: None,
            meta: None,
        });
    }
    hits
}

pub(crate) fn parse_github_repos_json(body: &Value, limit: usize) -> Vec<SearchHit> {
    let mut hits = Vec::new();
    let Some(items) = body.get("items").and_then(Value::as_array) else {
        return hits;
    };
    for item in items.iter().take(limit) {
        let Some(full_name) = item.get("full_name").and_then(Value::as_str) else {
            continue;
        };
        let Some(html_url) = item.get("html_url").and_then(Value::as_str) else {
            continue;
        };
        let desc = item
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let stars = item
            .get("stargazers_count")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let lang = item
            .get("language")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let updated = item
            .get("pushed_at")
            .or_else(|| item.get("updated_at"))
            .and_then(Value::as_str)
            .map(|s| s.chars().take(10).collect::<String>());
        hits.push(SearchHit {
            title: full_name.to_string(),
            url: html_url.to_string(),
            snippet: desc,
            source: "github".to_string(),
            published: updated,
            pdf_url: None,
            meta: Some(format!("★{stars} · {lang}")),
        });
    }
    hits
}

pub(crate) fn parse_arxiv_atom_xml(xml: &str, limit: usize) -> Vec<SearchHit> {
    let Ok(doc) = roxmltree::Document::parse(xml) else {
        return Vec::new();
    };
    let mut hits = Vec::new();
    for entry in doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "entry")
    {
        if hits.len() >= limit {
            break;
        }
        let child_text = |name: &str| -> String {
            entry
                .children()
                .find(|c| c.is_element() && c.tag_name().name() == name)
                .and_then(|c| c.text())
                .map(|t| t.split_whitespace().collect::<Vec<_>>().join(" "))
                .unwrap_or_default()
        };
        let title = child_text("title");
        let id_url = child_text("id");
        if title.is_empty() || id_url.is_empty() {
            continue;
        }
        let summary = child_text("summary");
        let published = {
            let p = child_text("published");
            if p.len() >= 10 {
                Some(p[..10].to_string())
            } else {
                None
            }
        };
        let authors: Vec<String> = entry
            .children()
            .filter(|c| c.is_element() && c.tag_name().name() == "author")
            .filter_map(|a| {
                a.children()
                    .find(|n| n.is_element() && n.tag_name().name() == "name")
                    .and_then(|n| n.text())
                    .map(|s| s.trim().to_string())
            })
            .take(4)
            .collect();
        let mut pdf_url = None;
        for link in entry
            .children()
            .filter(|c| c.is_element() && c.tag_name().name() == "link")
        {
            let is_pdf = link.attribute("title") == Some("pdf")
                || link.attribute("type") == Some("application/pdf");
            if is_pdf {
                if let Some(href) = link.attribute("href") {
                    pdf_url = Some(href.to_string());
                    break;
                }
            }
        }
        if pdf_url.is_none() && id_url.contains("/abs/") {
            pdf_url = Some(id_url.replace("/abs/", "/pdf/"));
        }
        let snippet = if summary.chars().count() > 360 {
            format!("{}…", summary.chars().take(360).collect::<String>())
        } else {
            summary
        };
        hits.push(SearchHit {
            title,
            url: id_url,
            snippet,
            source: "arxiv".to_string(),
            published,
            pdf_url,
            meta: (!authors.is_empty()).then(|| authors.join(", ")),
        });
    }
    hits
}

fn canonical_url_key(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Ok(mut u) = url::Url::parse(trimmed) {
        u.set_fragment(None);
        let mut s = u.to_string();
        if s.ends_with('/') {
            s.pop();
        }
        s.to_ascii_lowercase()
    } else {
        trimmed.trim_end_matches('/').to_ascii_lowercase()
    }
}

fn dedup_hits(all: Vec<SearchHit>, max_total: usize) -> Vec<SearchHit> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(all.len().min(max_total));
    for hit in all {
        let key = canonical_url_key(&hit.url);
        if seen.insert(key) {
            out.push(hit);
            if out.len() >= max_total {
                break;
            }
        }
    }
    out
}

const MAX_RETRY_AFTER: u64 = 60;

struct SearchGate {
    slots: Semaphore,
    cooldown: std::sync::Mutex<Option<Instant>>,
}

impl SearchGate {
    const fn new() -> Self {
        Self {
            slots: Semaphore::const_new(2),
            cooldown: std::sync::Mutex::new(None),
        }
    }

    async fn enter(&self) -> Result<tokio::sync::SemaphorePermit<'_>, &'static str> {
        let permit = self.slots.acquire().await.map_err(|_| "closed")?;
        if self
            .cooldown
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some_and(|until| until > Instant::now())
        {
            return Err("in backoff after upstream rejection");
        }
        Ok(permit)
    }

    fn note_status(&self, response: &reqwest::Response) {
        if matches!(response.status().as_u16(), 403 | 429) {
            let seconds = response
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(5)
                .clamp(1, MAX_RETRY_AFTER);
            let mut cooldown = self.cooldown.lock().unwrap_or_else(|e| e.into_inner());
            let until = Instant::now() + Duration::from_secs(seconds);
            *cooldown = Some(cooldown.map_or(until, |prior| prior.max(until)));
        }
    }
}

static DDG_GATE: SearchGate = SearchGate::new();
static WIKI_GATE: SearchGate = SearchGate::new();
static EXA_FREE_GATE: SearchGate = SearchGate::new();
static KEENABLE_FREE_GATE: SearchGate = SearchGate::new();

fn wikipedia_language(query: &str) -> &'static str {
    if query.chars().any(|c| matches!(c, '\u{3400}'..='\u{9fff}' | '\u{f900}'..='\u{faff}' | '\u{20000}'..='\u{323af}')) {
        "zh"
    } else {
        "en"
    }
}

async fn fallback_response(
    gate: &SearchGate,
    request: reqwest::RequestBuilder,
) -> Result<(tokio::sync::SemaphorePermit<'_>, reqwest::Response), String> {
    let permit = gate.enter().await.map_err(str::to_owned)?;
    let response = request
        .send()
        .await
        .map_err(|_| "request failed".to_string())?;
    gate.note_status(&response);
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status().as_u16()));
    }
    Ok((permit, response))
}

async fn run_wiki(
    client: &reqwest::Client,
    endpoints: &SearchEndpoints,
    query: &str,
    limit: usize,
) -> Result<Vec<SearchHit>, String> {
    let lang = wikipedia_language(query);
    let url = endpoints.wikipedia_api.replace(
        "https://en.wikipedia.org/",
        &format!("https://{lang}.wikipedia.org/"),
    );
    let mut url = url::Url::parse(&url).map_err(|_| "invalid Wikipedia endpoint")?;
    url.query_pairs_mut().extend_pairs([
        ("action", "query"),
        ("list", "search"),
        ("srsearch", query),
        ("srlimit", &limit.to_string()),
        ("format", "json"),
    ]);
    let (_permit, response) = fallback_response(&WIKI_GATE, client.get(url)).await?;
    let value: Value = response
        .json()
        .await
        .map_err(|_| "invalid JSON".to_string())?;
    if !value.pointer("/query/search").is_some_and(Value::is_array) {
        return Err("invalid search results".into());
    }
    Ok(parse_wikipedia_json(&value, limit, lang))
}

async fn run_ddg(
    client: &reqwest::Client,
    endpoints: &SearchEndpoints,
    query: &str,
    limit: usize,
) -> Result<Vec<SearchHit>, String> {
    let mut url = url::Url::parse(&endpoints.ddg_html).map_err(|_| "invalid DDG endpoint")?;
    url.query_pairs_mut().append_pair("q", query);
    let (_permit, response) = fallback_response(&DDG_GATE, client.get(url)).await?;
    let body = response
        .text()
        .await
        .map_err(|_| "unreadable HTML".to_string())?;
    let hits = parse_duckduckgo_html(&body, limit);
    if hits.is_empty() && !body.contains("result--no-result") {
        // A 200 response can be a challenge page; don't treat it as a working search.
        return Err("no recognizable search results".into());
    }
    Ok(hits)
}

async fn run_github(
    client: &reqwest::Client,
    endpoints: &SearchEndpoints,
    query: &str,
    limit: usize,
) -> (Vec<SearchHit>, Option<String>) {
    let encoded = urlencoding::encode(query);
    let url = format!(
        "{}?q={encoded}&per_page={limit}&sort=stars&order=desc",
        endpoints.github_api
    );
    let mut req = client
        .get(&url)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json");
    if let Ok(token) = std::env::var("GITHUB_TOKEN") {
        let token = token.trim();
        if !token.is_empty() {
            req = req.bearer_auth(token);
        }
    }
    match req.send().await {
        Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
            Ok(val) => (parse_github_repos_json(&val, limit), None),
            Err(err) => (Vec::new(), Some(format!("github json parse error: {err}"))),
        },
        Ok(resp) => (
            Vec::new(),
            Some(format!("github HTTP {}", resp.status().as_u16())),
        ),
        Err(err) => (Vec::new(), Some(format!("github request failed: {err}"))),
    }
}

async fn run_arxiv(
    client: &reqwest::Client,
    endpoints: &SearchEndpoints,
    query: &str,
    limit: usize,
) -> (Vec<SearchHit>, Option<String>) {
    let encoded = urlencoding::encode(query);
    let url = format!(
        "{}?search_query=all:{encoded}&start=0&max_results={limit}&sortBy=relevance&sortOrder=descending",
        endpoints.arxiv_api
    );
    match client
        .get(&url)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => match resp.text().await {
            Ok(xml) => (parse_arxiv_atom_xml(&xml, limit), None),
            Err(err) => (Vec::new(), Some(format!("arxiv read error: {err}"))),
        },
        Ok(resp) => (
            Vec::new(),
            Some(format!("arxiv HTTP {}", resp.status().as_u16())),
        ),
        Err(err) => (Vec::new(), Some(format!("arxiv request failed: {err}"))),
    }
}

fn configured_request(
    client: &reqwest::Client,
    cfg: &WebSearchSettings,
    query: &str,
    limit: usize,
) -> Result<reqwest::RequestBuilder, &'static str> {
    let key = cfg.api_key.as_deref().filter(|k| !k.is_empty());
    let required_key = || key.ok_or("credential not configured");
    let endpoint = |default: &'static str| cfg.endpoint.as_deref().unwrap_or(default);
    Ok(match cfg.provider.as_str() {
        "exa_mcp_free" => client
            .post(endpoint("https://mcp.exa.ai/mcp"))
            .header("accept", "application/json, text/event-stream")
            .json(
                &json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
                "name":"web_search_exa","arguments":{"query":query,"numResults":limit}}}),
            ),
        "exa_search_api" => client
            .post(endpoint("https://api.exa.ai/search"))
            .header("x-api-key", required_key()?)
            .json(&json!({"query":query,"numResults":limit})),
        "tavily" => client
            .post(endpoint("https://api.tavily.com/search"))
            .bearer_auth(required_key()?)
            .json(&json!({"query":query,"max_results":limit})),
        "deepseek" => {
            if query.chars().count() > 128 {
                return Err("query exceeds 128 characters");
            }
            client
                .post(endpoint("https://api.deepseek.com/v1/tools/search"))
                .bearer_auth(required_key()?)
                .json(&json!({"query":query,"count":limit,"need_content":false}))
        }
        "keenable" => {
            let url = if key.is_some() {
                "https://api.keenable.ai/v1/search"
            } else {
                "https://api.keenable.ai/v1/search/public"
            };
            let request = client
                .post(endpoint(url))
                .header("X-Keenable-Title", "OpenBitFun")
                .json(&json!({"query":query,"max_results":limit}));
            match key {
                Some(key) => request.header("x-api-key", key),
                None => request,
            }
        }
        "openbitfun_search_http" => {
            let url =
                url::Url::parse(endpoint("")).map_err(|_| "endpoint not configured or invalid")?;
            let loopback = match url.host() {
                Some(url::Host::Domain(host)) => host.eq_ignore_ascii_case("localhost"),
                Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
                Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
                None => false,
            };
            if !(url.scheme() == "https" || url.scheme() == "http" && loopback)
                || !url.username().is_empty()
                || url.password().is_some()
                || url.fragment().is_some()
            {
                return Err("use an HTTPS or loopback endpoint without user info or fragment");
            }
            let req = client
                .post(url)
                .header("accept", "application/vnd.openbitfun.web-search.v1+json")
                .json(&json!({"query":query,"maxResults":limit}));
            match cfg.auth_mode.as_deref().unwrap_or("none") {
                "" | "none" => req,
                "bearer" => req.bearer_auth(required_key()?),
                "header" => {
                    let name = reqwest::header::HeaderName::from_bytes(
                        cfg.auth_header.as_deref().unwrap_or("").as_bytes(),
                    )
                    .map_err(|_| "invalid authentication header")?;
                    if [
                        "host",
                        "content-length",
                        "content-type",
                        "accept",
                        "user-agent",
                        "authorization",
                        "proxy-authorization",
                        "cookie",
                        "set-cookie",
                        "connection",
                        "transfer-encoding",
                        "te",
                        "trailer",
                        "upgrade",
                        "origin",
                        "referer",
                    ]
                    .contains(&name.as_str())
                    {
                        return Err("authentication cannot override a protocol-managed header");
                    }
                    req.header(name, required_key()?)
                }
                _ => return Err("unsupported authentication mode"),
            }
        }
        "searxng" => {
            let mut url =
                url::Url::parse(cfg.endpoint.as_deref().ok_or("endpoint not configured")?)
                    .map_err(|_| "invalid SearXNG endpoint")?;
            url.query_pairs_mut()
                .append_pair("q", query)
                .append_pair("format", "json");
            client.get(url)
        }
        _ => return Err("unsupported search provider"),
    })
}

fn external_hit(
    provider: &str,
    title: &str,
    url: &str,
    snippet: &str,
    published: Option<&str>,
    author: Option<&str>,
) -> Option<SearchHit> {
    let parsed = url::Url::parse(url).ok()?;
    if !matches!(parsed.scheme(), "https" | "http")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return None;
    }
    Some(SearchHit {
        title: title.trim().chars().take(512).collect(),
        url: parsed.to_string(),
        snippet: snippet.trim().chars().take(600).collect(),
        source: format!("external:{provider}"),
        published: published.map(|p| p.chars().take(32).collect()),
        pdf_url: None,
        meta: author.map(|a| a.chars().take(256).collect()),
    })
}

fn parse_exa_mcp(body: &str, limit: usize) -> Result<Vec<SearchHit>, String> {
    let rpc = std::iter::once(body)
        .chain(
            body.lines()
                .filter_map(|line| line.strip_prefix("data:").map(str::trim)),
        )
        .filter_map(|data| serde_json::from_str::<Value>(data).ok())
        .find(|v| v.get("result").is_some() || v.get("error").is_some())
        .ok_or("invalid MCP response")?;
    if rpc.get("error").is_some()
        || rpc.pointer("/result/isError").and_then(Value::as_bool) == Some(true)
    {
        return Err("MCP search rejected the request".into());
    }
    let content = rpc
        .pointer("/result/content")
        .and_then(Value::as_array)
        .ok_or("invalid MCP content")?;
    let mut hits = Vec::new();
    for text in content
        .iter()
        .filter_map(|v| v.get("text").and_then(Value::as_str))
    {
        for entry in text.split("\nTitle: ").flat_map(|entry| {
            entry
                .strip_prefix("Title: ")
                .into_iter()
                .chain((!entry.starts_with("Title: ")).then_some(entry))
        }) {
            let mut lines = entry.lines();
            let title = lines.next().unwrap_or("");
            let field = |prefix: &str| {
                lines
                    .clone()
                    .find_map(|line| line.strip_prefix(prefix).map(str::trim))
            };
            if let Some(url) = field("URL: ") {
                if let Some(hit) = external_hit(
                    "exa_mcp_free",
                    title,
                    url,
                    field("Text: ").unwrap_or(""),
                    field("Published Date: ").or_else(|| field("Published: ")),
                    field("Author: "),
                ) {
                    hits.push(hit);
                    if hits.len() >= limit {
                        return Ok(hits);
                    }
                }
            }
        }
    }
    if hits.is_empty() {
        return Err("no recognizable MCP search results".into());
    }
    Ok(hits)
}

async fn run_external(
    client: &reqwest::Client,
    cfg: &WebSearchSettings,
    query: &str,
    limit: usize,
) -> Result<Vec<SearchHit>, String> {
    let request = configured_request(client, cfg, query, limit)?;
    let gate = match cfg.provider.as_str() {
        "exa_mcp_free" => Some(&EXA_FREE_GATE),
        "keenable" if cfg.api_key.is_none() => Some(&KEENABLE_FREE_GATE),
        _ => None,
    };
    let (_permit, mut response) = if let Some(gate) = gate {
        let (permit, response) = fallback_response(gate, request).await?;
        (Some(permit), response)
    } else {
        let response = request.send().await.map_err(|_| "request failed")?;
        if !response.status().is_success() {
            return Err(format!("HTTP {}", response.status().as_u16()));
        }
        (None, response)
    };
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "unreadable response")? {
        if bytes.len() + chunk.len() > 1024 * 1024 {
            return Err("response too large".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if cfg.provider == "exa_mcp_free" {
        return parse_exa_mcp(
            std::str::from_utf8(&bytes).map_err(|_| "invalid UTF-8")?,
            limit,
        );
    }
    let body: Value = serde_json::from_slice(&bytes).map_err(|_| "invalid JSON")?;
    let results = body
        .get("results")
        .and_then(Value::as_array)
        .ok_or("invalid search results")?;
    let hits: Vec<_> = results
        .iter()
        .filter_map(|item| {
            let field = |key: &str| item.get(key).and_then(Value::as_str);
            let url = field("url")?;
            external_hit(
                &cfg.provider,
                field("title").unwrap_or(url),
                url,
                field("content").or_else(|| field("text")).unwrap_or(""),
                field("publishedAt")
                    .or_else(|| field("publishedDate"))
                    .or_else(|| field("published_at"))
                    .or_else(|| field("published_date"))
                    .or_else(|| field("date")),
                field("author"),
            )
        })
        .take(limit)
        .collect();
    if hits.is_empty() && !results.is_empty() {
        return Err("no valid search results".into());
    }
    Ok(hits)
}

async fn run_web(
    client: &reqwest::Client,
    endpoints: &SearchEndpoints,
    query: &str,
    limit: usize,
    ctx: &ToolCtx,
    fixture: bool,
) -> (Vec<SearchHit>, Vec<String>, bool) {
    let mut warnings = Vec::new();
    let mut reached = false;
    let mut providers = Vec::new();
    if let Some(configured) = &endpoints.external {
        providers.push(Arc::clone(configured));
    }
    if !fixture {
        for id in ["exa_mcp_free", "keenable"] {
            if !providers
                .iter()
                .any(|p| p.provider == id && p.api_key.is_none())
            {
                providers.push(Arc::new(WebSearchSettings {
                    provider: id.into(),
                    ..Default::default()
                }));
            }
        }
    }
    for provider in providers {
        // No redirect: keyed headers and request bodies stay with their configured provider.
        let result = async {
            let mut builder = reqwest::Client::builder()
                .user_agent(USER_AGENT)
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(7));
            if provider
                .endpoint
                .as_deref()
                .is_some_and(flint_kernel::providers::is_loopback_url)
            {
                builder = builder.no_proxy();
            } else if let Some(p) = ctx.config.http_proxy() {
                let mut proxy = reqwest::Proxy::all(p.url).map_err(|_| "invalid HTTP proxy")?;
                if let Some(user) = p.username {
                    proxy = proxy.basic_auth(user, p.password.unwrap_or(""));
                }
                builder = builder.proxy(proxy);
            }
            let client = builder.build().map_err(|_| "cannot build HTTP client")?;
            run_external(&client, &provider, query, limit).await
        };
        match tokio::time::timeout(Duration::from_secs(8), result).await {
            Ok(Ok(hits)) if !hits.is_empty() => return (hits, warnings, true),
            Ok(Ok(_)) => reached = true,
            Ok(Err(err)) => warnings.push(format!("{}: {err}", provider.provider)),
            Err(_) => warnings.push(format!("{}: timed out", provider.provider)),
        }
    }
    match tokio::time::timeout(
        Duration::from_secs(5),
        run_wiki(client, endpoints, query, limit),
    )
    .await
    {
        Ok(Ok(hits)) if !hits.is_empty() => return (hits, warnings, true),
        Ok(Ok(_)) => reached = true,
        Ok(Err(err)) => warnings.push(format!("wikipedia: {err}")),
        Err(_) => warnings.push("wikipedia: timed out".into()),
    }
    match tokio::time::timeout(
        Duration::from_secs(5),
        run_ddg(client, endpoints, query, limit),
    )
    .await
    {
        Ok(Ok(hits)) => return (hits, warnings, true),
        Ok(Err(err)) => warnings.push(format!("ddg: {err}")),
        Err(_) => warnings.push("ddg: timed out".into()),
    }
    (Vec::new(), warnings, reached)
}

fn parse_sources(input: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let push_norm = |out: &mut Vec<String>, s: &str| match s.trim().to_ascii_lowercase().as_str() {
        "all" | "web" | "ddg" | "general" => {
            if !out.iter().any(|x| x == "web") {
                out.push("web".to_string());
            }
        }
        "github" | "gh" | "code" => {
            if !out.iter().any(|x| x == "github") {
                out.push("github".to_string());
            }
        }
        "arxiv" | "paper" | "papers" | "scholar" => {
            if !out.iter().any(|x| x == "arxiv") {
                out.push("arxiv".to_string());
            }
        }
        _ => {}
    };

    if let Some(arr) = input.get("sources").and_then(Value::as_array) {
        for v in arr {
            if let Some(s) = v.as_str() {
                push_norm(&mut out, s);
            }
        }
    } else if let Some(s) = input
        .get("sources")
        .or_else(|| input.get("source"))
        .and_then(Value::as_str)
    {
        for part in s.split(',') {
            push_norm(&mut out, part);
        }
    }
    if out.is_empty() {
        out.push("web".to_string());
    }
    out
}

fn format_hits_markdown(query: &str, hits: &[SearchHit], warnings: &[String]) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "WebSearch `{query}` — {} result(s):\n",
        hits.len()
    ));
    for (idx, h) in hits.iter().enumerate() {
        let mut tags = vec![h.source.clone()];
        if let Some(pub_date) = &h.published {
            tags.push(pub_date.clone());
        }
        if let Some(meta) = &h.meta {
            tags.push(meta.clone());
        }
        out.push_str(&format!(
            "\n[{}] {} ({})\n    URL: {}\n",
            idx + 1,
            h.title,
            tags.join(" | "),
            h.url
        ));
        if let Some(pdf) = &h.pdf_url {
            out.push_str(&format!("    PDF: {pdf}\n"));
        }
        if !h.snippet.is_empty() {
            out.push_str(&format!("    {}\n", h.snippet));
        }
    }
    if !warnings.is_empty() {
        out.push_str("\nNotes:\n");
        for w in warnings {
            out.push_str(&format!("- {w}\n"));
        }
    }
    out
}

#[async_trait]
impl KernelTool for WebSearchTool {
    fn name(&self) -> &str {
        "WebSearch"
    }

    fn description(&self) -> String {
        "Search public web pages via a configured or zero-key backend. Select GitHub repositories or arXiv papers explicitly. Returns titles, URLs, snippets and PDF links where available.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Search query keywords or paper/repo name."
                },
                "sources": {
                    "type": "array",
                    "items": { "type": "string", "enum": ["web", "github", "arxiv", "all"] },
                    "description": "Free built-in sources to query (default: [\"web\"]). Select \"github\" / \"arxiv\" explicitly for repositories and papers. Legacy \"all\" means general web search."
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 20,
                    "description": "Maximum total deduplicated results to return (default 8)."
                }
            },
            "required": ["query"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        if self.eager {
            ToolExposure::Eager
        } else {
            ToolExposure::Deferred
        }
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let query = input
            .get("query")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        vec![PermissionIntent::Network {
            target: format!("search:{query}"),
        }]
    }

    fn display_description(&self, input: &Value) -> String {
        let query = input
            .get("query")
            .and_then(Value::as_str)
            .unwrap_or("query")
            .trim();
        format!("Search web: {query}")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let query = input
            .get("query")
            .or_else(|| input.get("q"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                ToolError::InvalidInput("WebSearch requires a non-empty `query`".into())
            })?;
        let limit = input
            .get("limit")
            .and_then(Value::as_u64)
            .map(|v| (v as usize).clamp(1, MAX_LIMIT))
            .unwrap_or(DEFAULT_LIMIT);
        let sources = parse_sources(&input);
        let endpoints = match &self.endpoints_override {
            Some(endpoints) => endpoints.clone(),
            None => SearchEndpoints::from_ctx(ctx).await,
        };
        let client = build_http_client(
            ctx.config.skip_ssl_verify,
            SEARCH_TIMEOUT_MS,
            &endpoints.ddg_html,
            ctx.config.http_proxy(),
        )
        .map_err(|e| ToolError::Execution(e.to_string()))?;
        // Dropping this future cancels requests and releases permits; don't detach workers.
        let (client, endpoints) = (&client, &endpoints);
        let tasks = sources.iter().map(|source| async move {
            match source.as_str() {
                "web" => {
                    run_web(
                        client,
                        endpoints,
                        query,
                        limit,
                        ctx,
                        self.endpoints_override.is_some(),
                    )
                    .await
                }
                "github" | "arxiv" => {
                    let (hits, warning) = if source == "github" {
                        run_github(client, endpoints, query, limit).await
                    } else {
                        run_arxiv(client, endpoints, query, limit).await
                    };
                    let available = warning.is_none();
                    (hits, warning.into_iter().collect(), available)
                }
                _ => unreachable!(),
            }
        });
        let joined = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => return Err(ToolError::Cancelled),
            res = join_all(tasks) => res,
        };
        let mut raw_hits = Vec::new();
        let mut warnings = Vec::new();
        let mut unavailable = Vec::new();
        let mut source_counts: HashMap<String, usize> = HashMap::new();
        for (source, (hits, notes, available)) in sources.iter().zip(joined) {
            if !available {
                unavailable.push(source);
            }
            for h in &hits {
                *source_counts.entry(h.source.clone()).or_insert(0) += 1;
            }
            raw_hits.extend(hits);
            warnings.extend(notes);
        }
        let hits = dedup_hits(raw_hits, limit);
        if unavailable.iter().any(|s| s.as_str() == "web") || unavailable.len() == sources.len() {
            return Ok(ToolOutput {
                is_error: true,
                content_for_llm: format!(
                    "WebSearch backend_unavailable for `{query}`.\n{}",
                    format_hits_markdown(query, &hits, &warnings)
                ),
                structured_result: Some(json!({"error":"backend_unavailable", "query":query,
                    "unavailableSources":unavailable,"warnings":warnings,"results":hits,"count":hits.len()})),
                ..Default::default()
            });
        }

        let content = format_hits_markdown(query, &hits, &warnings);
        Ok(ToolOutput {
            content_for_llm: content,
            structured_result: Some(json!({
                "query": query,
                "sources": sources,
                "count": hits.len(),
                "sourceCounts": source_counts,
                "warnings": warnings,
                "unavailableSources": unavailable,
                "results": hits,
            })),
            ..Default::default()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use flint_kernel::{noop_update_sink, HostPorts, KernelConfig};
    use std::sync::Arc;
    use tokio::net::TcpListener;
    use tokio_util::sync::CancellationToken;

    fn make_ctx(dir: &std::path::Path) -> ToolCtx {
        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.to_path_buf();
        ToolCtx {
            session_id: "sess-ws".into(),
            session_dir: dir.to_path_buf(),
            turn_id: "turn-1".into(),
            call_id: "call-1".into(),
            config: Arc::new(cfg),
            ports: HostPorts::local_default(dir),
            cancel: CancellationToken::new(),
        }
    }

    #[test]
    fn general_search_does_not_expand_to_arxiv_and_routes_chinese_wiki() {
        assert_eq!(parse_sources(&json!({"sources":["all"]})), ["web"]);
        assert_eq!(
            parse_sources(&json!({"sources":["all", "arxiv"]})),
            ["web", "arxiv"]
        );
        assert_eq!(wikipedia_language("Rust"), "en");
        assert_eq!(wikipedia_language("Rust 编译器"), "zh");
        let value = json!({"query":{"search":[{"title":"编译器"}]}});
        assert!(parse_wikipedia_json(&value, 1, "zh")[0]
            .url
            .starts_with("https://zh.wikipedia.org/wiki/"));
    }

    #[tokio::test]
    async fn runtime_reference_is_inherited_without_serializing_credentials() {
        let runtime = WebSearchRuntime::new(Arc::new(|| {
            Box::pin(async {
                WebSearchSettings {
                    provider: "deepseek".into(),
                    api_key: Some("fixture-secret".into()),
                    ..Default::default()
                }
            })
        }));
        let mut config = KernelConfig::default();
        runtime.attach(&mut config);
        let child = config.clone();
        assert!(!serde_json::to_string(&child)
            .unwrap()
            .contains("fixture-secret"));
        let dir = tempfile::tempdir().unwrap();
        let mut ctx = make_ctx(dir.path());
        ctx.config = Arc::new(child);
        let endpoints = SearchEndpoints::from_ctx(&ctx).await;
        assert_eq!(
            endpoints.external.unwrap().api_key.as_deref(),
            Some("fixture-secret")
        );
    }

    #[tokio::test]
    async fn reports_web_backend_unavailable_instead_of_searching_arxiv() {
        let app = Router::new()
            .route(
                "/failed",
                get(|| async { axum::http::StatusCode::SERVICE_UNAVAILABLE }),
            )
            .route(
                "/arxiv",
                get(|| async {
                    panic!("legacy all must not search arXiv");
                    #[allow(unreachable_code)]
                    ""
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let tool = WebSearchTool::with_endpoints(SearchEndpoints {
            ddg_html: format!("http://{addr}/failed"),
            wikipedia_api: format!("http://{addr}/failed"),
            github_api: String::new(),
            arxiv_api: format!("http://{addr}/arxiv"),
            external: None,
        });
        let dir = tempfile::tempdir().unwrap();
        let result = tool
            .execute(
                json!({"query":"一般查询","sources":["all"]}),
                &make_ctx(dir.path()),
                noop_update_sink(),
            )
            .await
            .unwrap();
        server.abort();
        assert!(result.is_error);
        let structured = result.structured_result.unwrap();
        assert_eq!(structured["error"], "backend_unavailable");
        assert_eq!(structured["unavailableSources"], json!(["web"]));
        assert_eq!(structured["warnings"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn parses_ddg_html_github_json_and_arxiv_atom_cleanly() {
        let ddg = r#"
        <div class="result">
          <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Frust-lang.org%2Fdocs">Rust &amp; Cargo Docs</a>
          <a class="result__snippet">Official <b>Rust</b> documentation &mdash; fast &amp; safe.</a>
        </div>
        <div class="result">
          <a href="https://example.org/guide" class="result__a">Guide</a>
          <div class="result__snippet">Step-by-step guide.</div>
        </div>"#;
        let hits = parse_duckduckgo_html(ddg, 5);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].url, "https://rust-lang.org/docs");
        assert_eq!(hits[0].title, "Rust & Cargo Docs");
        assert!(hits[0]
            .snippet
            .contains("Official Rust documentation — fast & safe."));

        let gh = json!({
            "items": [{
                "full_name": "flint-org/flint",
                "html_url": "https://github.com/flint-org/flint",
                "description": "Local-first AI agent shell",
                "stargazers_count": 4200,
                "language": "Rust",
                "pushed_at": "2026-12-18T10:00:00Z"
            }]
        });
        let gh_hits = parse_github_repos_json(&gh, 5);
        assert_eq!(gh_hits.len(), 1);
        assert_eq!(gh_hits[0].meta.as_deref(), Some("★4200 · Rust"));
        assert_eq!(gh_hits[0].published.as_deref(), Some("2026-12-18"));

        let atom = r#"<?xml version="1.0" encoding="UTF-8"?>
        <feed xmlns="http://www.w3.org/2005/Atom">
          <entry>
            <id>http://arxiv.org/abs/2501.01234v1</id>
            <published>2025-01-03T12:00:00Z</published>
            <title>IterResearch: Rolling Synthesis for Long-Horizon Search</title>
            <summary>We propose rolling synthesis drafts to prevent context suffocation.</summary>
            <author><name>Alice Lin</name></author>
            <author><name>Bob Chen</name></author>
            <link title="pdf" href="http://arxiv.org/pdf/2501.01234v1" type="application/pdf"/>
          </entry>
        </feed>"#;
        let arx_hits = parse_arxiv_atom_xml(atom, 5);
        assert_eq!(arx_hits.len(), 1);
        assert_eq!(
            arx_hits[0].pdf_url.as_deref(),
            Some("http://arxiv.org/pdf/2501.01234v1")
        );
        assert_eq!(arx_hits[0].meta.as_deref(), Some("Alice Lin, Bob Chen"));
    }

    #[tokio::test]
    async fn fans_out_explicit_sources_and_prefers_configured_provider() {
        let app = Router::new()
            .route(
                "/ddg",
                get(|| async {
                    r#"<div class="result"><a class="result__a" href="https://shared.test/paper/">Shared Paper</a><a class="result__snippet">From DDG</a></div>"#
                }),
            )
            .route(
                "/github",
                get(|| async {
                    Json(json!({
                        "items": [{
                            "full_name": "demo/research",
                            "html_url": "https://github.com/demo/research",
                            "description": "Research repo",
                            "stargazers_count": 99,
                            "language": "Rust",
                            "pushed_at": "2026-12-01T00:00:00Z"
                        }]
                    }))
                }),
            )
            .route(
                "/arxiv",
                get(|| async {
                    r#"<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>https://arxiv.org/abs/2612.00001</id><published>2026-12-10T00:00:00Z</published><title>Single-Model Research</title><summary>Zero extra models.</summary><author><name>Xiaoyu</name></author></entry></feed>"#
                }),
            )
            .route(
                "/tavily",
                post(|| async {
                    Json(json!({
                        "results": [{
                            "title": "Shared Paper (Tavily)",
                            "url": "https://shared.test/paper",
                            "content": "Primary high-signal snippet"
                        }]
                    }))
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let tool = WebSearchTool::with_endpoints(SearchEndpoints {
            ddg_html: format!("http://{addr}/ddg"),
            wikipedia_api: format!("http://{addr}/wiki"),
            github_api: format!("http://{addr}/github"),
            arxiv_api: format!("http://{addr}/arxiv"),
            external: Some(Arc::new(WebSearchSettings {
                provider: "tavily".into(),
                endpoint: Some(format!("http://{addr}/tavily")),
                api_key: Some("test-key".into()),
                ..Default::default()
            })),
        });
        let dir = tempfile::tempdir().unwrap();
        let ctx = make_ctx(dir.path());
        let out = tool
            .execute(
                json!({ "query": "single model research", "sources": ["web", "github", "arxiv"], "limit": 10 }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(!out.is_error, "{}", out.content_for_llm);
        let structured = out.structured_result.unwrap();
        // Three hits: configured web, explicitly requested GitHub and arXiv.
        assert_eq!(structured["count"], 3);
        assert!(out.content_for_llm.contains("Single-Model Research"));
        assert!(out
            .content_for_llm
            .contains("https://arxiv.org/pdf/2612.00001"));
        assert!(out.content_for_llm.contains("demo/research"));
        assert!(out.content_for_llm.contains("external:tavily"));
    }
}

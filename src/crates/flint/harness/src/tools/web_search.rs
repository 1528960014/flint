//! Zero-key built-in `WebSearch` tool for Research and Standard modes.
//!
//! Works out of the box with zero API keys by combining deterministic free sources:
//! - `web`: DuckDuckGo HTML search endpoint (with Wikipedia OpenSearch fallback)
//! - `github`: GitHub public repository search REST API (optionally honors `GITHUB_TOKEN`)
//! - `arxiv`: arXiv Atom query API parsed via `roxmltree` (returns abs + pdf URLs)
//!
//! Also supports at most ONE optional external search provider configured via
//! environment variables or `KernelConfig.metadata`:
//! - `tavily`: `FLINT_SEARCH_PROVIDER=tavily` + `FLINT_SEARCH_API_KEY` (or `TAVILY_API_KEY`)
//! - `exa`: `FLINT_SEARCH_PROVIDER=exa` + `FLINT_SEARCH_API_KEY` (or `EXA_API_KEY`)
//! - `searxng`: `FLINT_SEARCH_PROVIDER=searxng` + `FLINT_SEARCH_ENDPOINT` (or `SEARXNG_URL`)

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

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

#[derive(Debug, Clone)]
pub(crate) struct SearchEndpoints {
    pub ddg_html: String,
    pub wikipedia_api: String,
    pub github_api: String,
    pub arxiv_api: String,
    pub external: Option<ExternalProviderConfig>,
}

#[derive(Debug, Clone)]
pub(crate) enum ExternalProviderConfig {
    Tavily { endpoint: String, api_key: String },
    Exa { endpoint: String, api_key: String },
    SearXng { endpoint: String },
}

impl SearchEndpoints {
    pub(crate) fn from_ctx(ctx: &ToolCtx) -> Self {
        let meta = |key: &str| -> Option<String> {
            ctx.config
                .metadata
                .get(key)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    std::env::var(key)
                        .ok()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                })
        };

        let provider_hint = meta("FLINT_SEARCH_PROVIDER")
            .or_else(|| meta("research_search_provider"))
            .map(|s| s.to_ascii_lowercase());
        let shared_key = meta("FLINT_SEARCH_API_KEY").or_else(|| meta("research_search_api_key"));
        let shared_endpoint =
            meta("FLINT_SEARCH_ENDPOINT").or_else(|| meta("research_search_endpoint"));

        let external = match provider_hint.as_deref() {
            Some("tavily") => shared_key
                .or_else(|| meta("TAVILY_API_KEY"))
                .map(|api_key| ExternalProviderConfig::Tavily {
                    endpoint: shared_endpoint
                        .unwrap_or_else(|| "https://api.tavily.com/search".to_string()),
                    api_key,
                }),
            Some("exa") => shared_key
                .or_else(|| meta("EXA_API_KEY"))
                .map(|api_key| ExternalProviderConfig::Exa {
                    endpoint: shared_endpoint
                        .unwrap_or_else(|| "https://api.exa.ai/search".to_string()),
                    api_key,
                }),
            Some("searxng") => shared_endpoint
                .or_else(|| meta("SEARXNG_URL"))
                .map(|endpoint| ExternalProviderConfig::SearXng { endpoint }),
            _ => {
                // Auto-detect at most one external provider if explicitly configured via standard env vars.
                if let Some(endpoint) = meta("SEARXNG_URL") {
                    Some(ExternalProviderConfig::SearXng { endpoint })
                } else if let Some(api_key) = meta("TAVILY_API_KEY") {
                    Some(ExternalProviderConfig::Tavily {
                        endpoint: "https://api.tavily.com/search".to_string(),
                        api_key,
                    })
                } else if let Some(api_key) = meta("EXA_API_KEY") {
                    Some(ExternalProviderConfig::Exa {
                        endpoint: "https://api.exa.ai/search".to_string(),
                        api_key,
                    })
                } else {
                    None
                }
            }
        };

        Self {
            ddg_html: "https://html.duckduckgo.com/html/".to_string(),
            wikipedia_api: "https://en.wikipedia.org/w/api.php".to_string(),
            github_api: "https://api.github.com/search/repositories".to_string(),
            arxiv_api: "https://export.arxiv.org/api/query".to_string(),
            external,
        }
    }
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

pub(crate) fn parse_wikipedia_json(body: &Value, limit: usize) -> Vec<SearchHit> {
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
            url: format!("https://en.wikipedia.org/wiki/{slug}"),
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

async fn run_ddg_and_wiki(
    client: &reqwest::Client,
    endpoints: &SearchEndpoints,
    query: &str,
    limit: usize,
) -> (Vec<SearchHit>, Option<String>) {
    let encoded = urlencoding::encode(query);
    let url = format!("{}?q={encoded}", endpoints.ddg_html);
    let mut warning = None;
    match client
        .get(&url)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header(reqwest::header::ACCEPT, "text/html,application/xhtml+xml")
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            if let Ok(body) = resp.text().await {
                let hits = parse_duckduckgo_html(&body, limit);
                if !hits.is_empty() {
                    return (hits, None);
                }
                warning = Some("ddg returned 0 parsed results; fell back to wikipedia".to_string());
            }
        }
        Ok(resp) => {
            warning = Some(format!(
                "ddg HTTP {}; fell back to wikipedia",
                resp.status().as_u16()
            ));
        }
        Err(err) => {
            warning = Some(format!("ddg failed ({err}); fell back to wikipedia"));
        }
    }

    let wiki_url = format!(
        "{}?action=query&list=search&srsearch={encoded}&srlimit={limit}&format=json",
        endpoints.wikipedia_api
    );
    match client
        .get(&wiki_url)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            if let Ok(val) = resp.json::<Value>().await {
                return (parse_wikipedia_json(&val, limit), warning);
            }
        }
        Ok(resp) => {
            let msg = format!("wikipedia HTTP {}", resp.status().as_u16());
            warning = Some(warning.map_or(msg.clone(), |w| format!("{w}; {msg}")));
        }
        Err(err) => {
            let msg = format!("wikipedia failed ({err})");
            warning = Some(warning.map_or(msg.clone(), |w| format!("{w}; {msg}")));
        }
    }
    (Vec::new(), warning)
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

async fn run_external(
    client: &reqwest::Client,
    cfg: &ExternalProviderConfig,
    query: &str,
    limit: usize,
) -> (Vec<SearchHit>, Option<String>) {
    match cfg {
        ExternalProviderConfig::Tavily { endpoint, api_key } => {
            let body = json!({
                "api_key": api_key,
                "query": query,
                "max_results": limit,
                "search_depth": "basic",
                "include_answer": false,
            });
            match client.post(endpoint).json(&body).send().await {
                Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
                    Ok(val) => {
                        let hits = val
                            .get("results")
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .take(limit)
                                    .filter_map(|item| {
                                        let url = item.get("url").and_then(Value::as_str)?;
                                        let title = item
                                            .get("title")
                                            .and_then(Value::as_str)
                                            .unwrap_or(url);
                                        let snippet = item
                                            .get("content")
                                            .and_then(Value::as_str)
                                            .unwrap_or("");
                                        Some(SearchHit {
                                            title: title.to_string(),
                                            url: url.to_string(),
                                            snippet: snippet.trim().to_string(),
                                            source: "external:tavily".to_string(),
                                            published: item
                                                .get("published_date")
                                                .and_then(Value::as_str)
                                                .map(ToString::to_string),
                                            pdf_url: None,
                                            meta: None,
                                        })
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        (hits, None)
                    }
                    Err(err) => (Vec::new(), Some(format!("tavily json error: {err}"))),
                },
                Ok(resp) => (
                    Vec::new(),
                    Some(format!("tavily HTTP {}", resp.status().as_u16())),
                ),
                Err(err) => (Vec::new(), Some(format!("tavily request failed: {err}"))),
            }
        }
        ExternalProviderConfig::Exa { endpoint, api_key } => {
            let body = json!({
                "query": query,
                "numResults": limit,
                "contents": { "highlights": { "numSentences": 2 } }
            });
            match client
                .post(endpoint)
                .header("x-api-key", api_key)
                .json(&body)
                .send()
                .await
            {
                Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
                    Ok(val) => {
                        let hits = val
                            .get("results")
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .take(limit)
                                    .filter_map(|item| {
                                        let url = item.get("url").and_then(Value::as_str)?;
                                        let title = item
                                            .get("title")
                                            .and_then(Value::as_str)
                                            .unwrap_or(url);
                                        let snippet = item
                                            .get("highlights")
                                            .and_then(Value::as_array)
                                            .and_then(|hs| hs.first())
                                            .and_then(Value::as_str)
                                            .or_else(|| item.get("text").and_then(Value::as_str))
                                            .unwrap_or("");
                                        Some(SearchHit {
                                            title: title.to_string(),
                                            url: url.to_string(),
                                            snippet: snippet.trim().to_string(),
                                            source: "external:exa".to_string(),
                                            published: item
                                                .get("publishedDate")
                                                .and_then(Value::as_str)
                                                .map(|s| s.chars().take(10).collect()),
                                            pdf_url: None,
                                            meta: None,
                                        })
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        (hits, None)
                    }
                    Err(err) => (Vec::new(), Some(format!("exa json error: {err}"))),
                },
                Ok(resp) => (
                    Vec::new(),
                    Some(format!("exa HTTP {}", resp.status().as_u16())),
                ),
                Err(err) => (Vec::new(), Some(format!("exa request failed: {err}"))),
            }
        }
        ExternalProviderConfig::SearXng { endpoint } => {
            let sep = if endpoint.contains('?') { '&' } else { '?' };
            let url = format!(
                "{endpoint}{sep}q={}&format=json",
                urlencoding::encode(query)
            );
            match client
                .get(&url)
                .header(reqwest::header::USER_AGENT, USER_AGENT)
                .send()
                .await
            {
                Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
                    Ok(val) => {
                        let hits = val
                            .get("results")
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .take(limit)
                                    .filter_map(|item| {
                                        let url = item.get("url").and_then(Value::as_str)?;
                                        let title = item
                                            .get("title")
                                            .and_then(Value::as_str)
                                            .unwrap_or(url);
                                        let snippet = item
                                            .get("content")
                                            .and_then(Value::as_str)
                                            .unwrap_or("");
                                        Some(SearchHit {
                                            title: title.to_string(),
                                            url: url.to_string(),
                                            snippet: snippet.trim().to_string(),
                                            source: "external:searxng".to_string(),
                                            published: item
                                                .get("publishedDate")
                                                .and_then(Value::as_str)
                                                .map(|s| s.chars().take(10).collect()),
                                            pdf_url: None,
                                            meta: None,
                                        })
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        (hits, None)
                    }
                    Err(err) => (Vec::new(), Some(format!("searxng json error: {err}"))),
                },
                Ok(resp) => (
                    Vec::new(),
                    Some(format!("searxng HTTP {}", resp.status().as_u16())),
                ),
                Err(err) => (Vec::new(), Some(format!("searxng request failed: {err}"))),
            }
        }
    }
}

fn parse_sources(input: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let push_norm = |out: &mut Vec<String>, s: &str| {
        match s.trim().to_ascii_lowercase().as_str() {
            "all" => {
                for src in ["web", "github", "arxiv"] {
                    if !out.iter().any(|x| x == src) {
                        out.push(src.to_string());
                    }
                }
            }
            "web" | "ddg" | "general" => {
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
        }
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
        "Search public web pages, GitHub repositories, and arXiv papers with zero API keys required (and automatically merges an optional configured Tavily/Exa/SearXNG backend if present). Returns deduplicated titles, URLs, snippets, and arXiv PDF links.".into()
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
                    "description": "Free built-in sources to query (default: [\"web\"]). Use [\"all\"] or include \"github\" / \"arxiv\" for repositories and papers."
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
            .ok_or_else(|| ToolError::InvalidInput("WebSearch requires a non-empty `query`".into()))?;
        let limit = input
            .get("limit")
            .and_then(Value::as_u64)
            .map(|v| (v as usize).clamp(1, MAX_LIMIT))
            .unwrap_or(DEFAULT_LIMIT);
        let sources = parse_sources(&input);
        let endpoints = self
            .endpoints_override
            .clone()
            .unwrap_or_else(|| SearchEndpoints::from_ctx(ctx));

        let client = build_http_client(
            ctx.config.skip_ssl_verify,
            SEARCH_TIMEOUT_MS,
            &endpoints.ddg_html,
            ctx.config.http_proxy(),
        )
        .map_err(|e| ToolError::Execution(e.to_string()))?;

        let mut tasks = Vec::new();
        if let Some(ext) = endpoints.external.clone() {
            let client = client.clone();
            let q = query.to_string();
            tasks.push(tokio::spawn(async move {
                run_external(&client, &ext, &q, limit).await
            }));
        }
        for src in &sources {
            let client = client.clone();
            let ep = endpoints.clone();
            let q = query.to_string();
            let per_source = limit.max(5);
            match src.as_str() {
                "web" => tasks.push(tokio::spawn(async move {
                    run_ddg_and_wiki(&client, &ep, &q, per_source).await
                })),
                "github" => tasks.push(tokio::spawn(async move {
                    run_github(&client, &ep, &q, per_source).await
                })),
                "arxiv" => tasks.push(tokio::spawn(async move {
                    run_arxiv(&client, &ep, &q, per_source).await
                })),
                _ => {}
            }
        }

        let abort_handles: Vec<_> = tasks.iter().map(|t| t.abort_handle()).collect();
        let joined = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => {
                for h in &abort_handles { h.abort(); }
                return Err(ToolError::Cancelled);
            }
            res = join_all(tasks) => res,
        };

        let mut raw_hits = Vec::new();
        let mut warnings = Vec::new();
        let mut source_counts: HashMap<String, usize> = HashMap::new();
        for item in joined {
            match item {
                Ok((hits, warn)) => {
                    for h in &hits {
                        *source_counts.entry(h.source.clone()).or_insert(0) += 1;
                    }
                    raw_hits.extend(hits);
                    if let Some(w) = warn {
                        warnings.push(w);
                    }
                }
                Err(err) => warnings.push(format!("search worker join error: {err}")),
            }
        }

        let hits = dedup_hits(raw_hits, limit);
        if hits.is_empty() && !warnings.is_empty() {
            return Ok(ToolOutput::error(format!(
                "WebSearch `{query}` returned 0 results.\nWarnings:\n- {}",
                warnings.join("\n- ")
            )));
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
        assert!(hits[0].snippet.contains("Official Rust documentation — fast & safe."));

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
        assert_eq!(arx_hits[0].pdf_url.as_deref(), Some("http://arxiv.org/pdf/2501.01234v1"));
        assert_eq!(arx_hits[0].meta.as_deref(), Some("Alice Lin, Bob Chen"));
    }

    #[tokio::test]
    async fn fans_out_all_sources_and_merges_optional_external_provider_with_dedup() {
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
            external: Some(ExternalProviderConfig::Tavily {
                endpoint: format!("http://{addr}/tavily"),
                api_key: "test-key".into(),
            }),
        });
        let dir = tempfile::tempdir().unwrap();
        let ctx = make_ctx(dir.path());
        let out = tool
            .execute(
                json!({ "query": "single model research", "sources": ["all"], "limit": 10 }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(!out.is_error, "{}", out.content_for_llm);
        let structured = out.structured_result.unwrap();
        // 4 hits returned across sources, deduplicated down to 3 unique canonical URLs.
        assert_eq!(structured["count"], 3);
        assert!(out.content_for_llm.contains("Single-Model Research"));
        assert!(out.content_for_llm.contains("https://arxiv.org/pdf/2612.00001"));
        assert!(out.content_for_llm.contains("demo/research"));
        assert!(out.content_for_llm.contains("external:tavily"));
    }
}

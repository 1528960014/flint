//! Real Skill Marketplace discovery and installation bridge for `flint-daemon`.
//!
//! Aligns 1-to-1 with Tauri's `src/apps/desktop/src/api/skill_api.rs` and
//! `openbitfun_services_integrations::skillhub`:
//! - Concurrent multi-source discovery across `skills-sh` and `skillhub`
//!   providers with round-robin interleaving, deduplication, description cache,
//!   and optional diagnostics (`{ skills, sourceErrors }`).
//! - Real SkillHub ZIP download, safety validation, atomic staging, and
//!   `.openbitfun-skillhub.json` origin recording.
//! - Managed, project-staged `npx skills add` for repository packages. Publish
//!   only verified artifacts into the requested Flint scope, never into shared
//!   agent directories. Receipts retain the provider-qualified install ID.
//! - Always initializes the rustls crypto provider before building HTTP clients.

use crate::chat_ai::BoundedLruMap;
use crate::config::ConfigStore;
use openbitfun_core::service::config::types::{SkillMarketConfig, SkillMarketSource};
use openbitfun_services_integrations::skillhub::{
    self, portable_path_component, repository_coordinate, skill_page_url as build_safe_skill_page_url,
};
pub use openbitfun_services_integrations::skillhub::{
    unpack_package as unpack_skillhub_package, validate_slug, SkillHubClient,
    SkillHubFilter as SkillMarketFilter, SkillHubPageMeta as MarketPageMeta, SkillPackage,
    ORIGIN_FILE as SKILLHUB_ORIGIN_FILE,
};
use openbitfun_core::service::runtime::RuntimeManager;
use openbitfun_core::util::process_manager;
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};
use tokio::io::AsyncRead;
use tokio::sync::RwLock;
use tokio::task::JoinSet;
use tokio::time::timeout;
use uuid::Uuid;

pub const SKILLS_SEARCH_API_BASE: &str = "https://skills.sh";
const DEFAULT_MARKET_QUERY: &str = "skill";
const DEFAULT_MARKET_LIMIT: u32 = 12;
const MAX_MARKET_LIMIT: u32 = 500;
const MAX_OUTPUT_PREVIEW_CHARS: usize = 2000;
const MARKET_DESC_FETCH_TIMEOUT_SECS: u64 = 4;
const MARKET_DESC_FETCH_CONCURRENCY: usize = 6;
const MARKET_DESC_MAX_LEN: usize = 220;
const MARKET_DESC_MAX_HTML_BYTES: usize = 512 * 1024;

const MAX_EXTRACTED_BYTES: u64 = 50 * 1024 * 1024;
const MAX_FILES: usize = 1000;
const SKILL_RECEIPT_FILE: &str = ".flint-skill-install.json";
const INSTALL_TIMEOUT: Duration = Duration::from_secs(120);
const INSTALL_OUTPUT_BYTES: usize = 64 * 1024; // per pipe
const MAX_MANIFEST_BYTES: usize = 1024 * 1024;

const MARKET_DESCRIPTION_CACHE_CAPACITY: usize = 512;
const MARKET_DETAIL_CACHE_CAPACITY: usize = 256;
const MARKET_META_CACHE_TTL: Duration = Duration::from_secs(600);
const MARKET_DETAIL_CACHE_TTL: Duration = Duration::from_secs(300);

static MARKET_DESCRIPTION_CACHE: LazyLock<RwLock<BoundedLruMap<String, String>>> =
    LazyLock::new(|| RwLock::new(BoundedLruMap::new(MARKET_DESCRIPTION_CACHE_CAPACITY)));

static MARKET_CATEGORIES_CACHE: LazyLock<RwLock<BoundedLruMap<String, (Instant, Value)>>> =
    LazyLock::new(|| RwLock::new(BoundedLruMap::new(16)));

static MARKET_COLLECTIONS_CACHE: LazyLock<RwLock<BoundedLruMap<String, (Instant, Value)>>> =
    LazyLock::new(|| RwLock::new(BoundedLruMap::new(16)));

static MARKET_DETAIL_CACHE: LazyLock<RwLock<BoundedLruMap<String, (Instant, Value)>>> =
    LazyLock::new(|| RwLock::new(BoundedLruMap::new(MARKET_DETAIL_CACHE_CAPACITY)));

// ─── Wire Types ──────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkillMarketItem {
    pub id: String,
    pub name: String,
    pub description: String,
    pub source: String,
    pub installs: u64,
    pub url: String,
    pub install_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub market_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub one_liner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary_zh: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stars: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub featured: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global_rank: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category_rank: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub featured_rank: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rank_tier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_category_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub_category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub_category_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_case_tags: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_cmd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub board_rank: Option<u32>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillMarketResults {
    pub skills: Vec<SkillMarketItem>,
    pub source_errors: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sources: Vec<MarketSourceLabel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_more: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MarketSourceLabel {
    pub id: String,
    pub name: String,
}

impl SkillMarketResults {
    pub fn into_response_value(self, include_diagnostics: bool) -> Result<Value, String> {
        if include_diagnostics {
            serde_json::to_value(self)
                .map_err(|e| format!("Failed to serialize skill market results: {e}"))
        } else if self.source_errors.is_empty() || !self.skills.is_empty() {
            serde_json::to_value(self.skills)
                .map_err(|e| format!("Failed to serialize skill market items: {e}"))
        } else {
            Err(self.source_errors.join("\n"))
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillMarketDownloadResult {
    pub package: String,
    pub level: String,
    pub installed_skills: Vec<String>,
    pub output: String,
}

#[derive(Debug, Clone, Deserialize)]
struct SkillSearchApiResponse {
    skills: Vec<SkillSearchApiItem>,
}

#[derive(Debug, Clone, Deserialize)]
struct SkillSearchApiItem {
    id: String,
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    source: String,
    #[serde(default)]
    installs: u64,
}

// ─── Config Loading ──────────────────────────────────────────────────────────

pub async fn load_skill_market_config(config_store: &ConfigStore) -> Result<SkillMarketConfig, String> {
    // ConfigStore supplies defaults only for absent settings. Never turn a
    // read/parse failure into permission to query public providers.
    let value = config_store.get_path(Some("app.skill_market")).await?;
    serde_json::from_value(value)
        .map_err(|_| "Invalid marketplace configuration".into())
}

pub fn normalize_market_limit(value: Option<u32>) -> u32 {
    value
        .unwrap_or(DEFAULT_MARKET_LIMIT)
        .clamp(1, MAX_MARKET_LIMIT)
}

// ─── SkillHub publication ───────────────────────────────────────────────────

/// Create-only compatibility API. Without an explicit level keep the v1 marker;
/// RPC installs always supply their scope and can update the same provenance.
pub fn install_skillhub_package(
    root: &Path,
    slug: &str,
    files: &SkillPackage,
    origin: &str,
) -> Result<(), String> {
    stage_skillhub(SkillTargetGuard::acquire(root, slug)?, slug, files, origin, None)?.publish()?;
    Ok(())
}

fn stage_skillhub(
    guard: SkillTargetGuard,
    slug: &str,
    files: &SkillPackage,
    origin: &str,
    level: Option<&str>,
) -> Result<StagedSkill, String> {
    if split_market_id(origin) != Some(("skillhub", slug)) {
        return Err("SkillHub origin does not match the installation target".into());
    }
    stage_skill(guard, slug, level, Origin::Market(origin), |stage| {
        files.write_to_stage(stage, origin)
    })
}

// Provider payloads and local imports cannot grant themselves provenance or
// delete authority. Only Flint writes these files in the publication stage.
fn reserved_install_metadata(name: &str) -> bool {
    [SKILL_RECEIPT_FILE, SKILLHUB_ORIGIN_FILE, ".flint-import.json", ".openbitfun-import.json"]
        .iter()
        .any(|reserved| name.eq_ignore_ascii_case(reserved))
}

pub(crate) fn read_regular_text(path: &Path, limit: usize) -> Result<String, String> {
    if !local_metadata(path)?.is_file() {
        return Err(format!("Not a regular file: {}", path.display()));
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .and_then(|file| file.take(limit as u64 + 1).read_to_end(&mut bytes))
        .map_err(|e| format!("Cannot read {}: {e}", path.display()))?;
    if bytes.len() > limit {
        return Err(format!("{} exceeds {limit} bytes", path.display()));
    }
    String::from_utf8(bytes).map_err(|_| format!("Invalid UTF-8 in {}", path.display()))
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SkillReceipt {
    version: u32,
    level: String,
    dir_name: String,
    // Exact result of marketplace discovery, not a display name or a bare repo.
    pub(crate) installation_id: Option<String>,
    // Two local sources with the same basename are not interchangeable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    local_source: Option<PathBuf>,
}

impl SkillReceipt {
    fn write(&self, stage: &Path) -> Result<(), String> {
        let json = serde_json::to_vec(self).map_err(|e| e.to_string())?;
        if json.len() > 8192 {
            return Err("Skill installation receipt is too large".into());
        }
        fs::write(stage.join(SKILL_RECEIPT_FILE), json)
            .map_err(|e| format!("Failed to record Skill installation: {e}"))
    }
}

pub(crate) fn write_install_receipt(
    stage: &Path, dir_name: &str, level: &str, installation_id: Option<&str>,
) -> Result<(), String> {
    validate_slug(dir_name)?;
    SkillReceipt {
        version: 1, dir_name: dir_name.into(), level: level.into(),
        installation_id: installation_id.map(str::to_owned), local_source: None,
    }.write(stage)
}

fn split_market_id(id: &str) -> Option<(&str, &str)> {
    let (provider, rest) = id.split_once(':')?;
    let (base, coordinate) = rest.split_once('#')?;
    let url = Url::parse(base).ok()?;
    if !matches!(url.scheme(), "https" | "http") || url.host().is_none()
        || !url.username().is_empty() || url.password().is_some() || url.query().is_some()
    {
        return None;
    }
    match provider {
        "skills-sh" => { repository_coordinate(coordinate).ok()?; }
        "skillhub" => { validate_slug(coordinate).ok()?; }
        _ => return None,
    }
    Some((provider, coordinate))
}

// Old UIs match SkillHub by ID and skills.sh by repository + manifest name.
// New clients can use installationId + level without coalescing two markets.
pub(crate) fn legacy_installation_source(id: &str) -> Option<String> {
    let (provider, coordinate) = split_market_id(id)?;
    if provider == "skillhub" {
        Some(id.into())
    } else {
        Some(repository_coordinate(coordinate).ok()?.0.into())
    }
}

/// Only call for a verified direct child of the appropriate native root.
pub(crate) fn read_install_receipt(dir: &Path, level: &str) -> Option<SkillReceipt> {
    let name = dir.file_name()?.to_str()?;
    if !local_metadata(dir).ok()?.is_dir() || validate_slug(name).is_err() {
        return None;
    }
    let path = dir.join(SKILL_RECEIPT_FILE);
    match fs::symlink_metadata(&path) {
        Ok(_) => {
            let receipt: SkillReceipt = serde_json::from_str(&read_regular_text(&path, 8192).ok()?).ok()?;
            if receipt.version != 1 || receipt.level != level || receipt.dir_name != name {
                return None;
            }
            if let Some(id) = &receipt.installation_id {
                let (provider, coordinate) = split_market_id(id)?;
                let slug = if provider == "skillhub" { coordinate } else { repository_coordinate(coordinate).ok()?.1 };
                if receipt.local_source.is_some() || slug != name {
                    return None;
                }
            }
            Some(receipt)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            // Older Flint SkillHub installs have a v1 origin but no receipt.
            // Never infer an install from the directory or manifest name alone.
            let installation_id = read_skillhub_installation_source(dir)?;
            Some(SkillReceipt {
                version: 1, dir_name: name.into(), level: level.into(),
                installation_id: Some(installation_id), local_source: None,
            })
        }
        Err(_) => None,
    }
}

/// Reads the original v1 SkillHub marker without following links.
pub fn read_skillhub_installation_source(skill_dir: &Path) -> Option<String> {
    if !local_metadata(skill_dir).ok()?.is_dir() { return None; }
    let raw = read_regular_text(&skill_dir.join(SKILLHUB_ORIGIN_FILE), 8192).ok()?;
    let marker: Value = serde_json::from_str(&raw).ok()?;
    if marker.get("version")?.as_u64()? != 1 { return None; }
    let source = marker.get("installationSource")?.as_str()?;
    let (provider, slug) = split_market_id(source)?;
    (provider == "skillhub" && Some(slug) == skill_dir.file_name()?.to_str())
        .then(|| source.to_string())
}

pub fn extract_skill_name_from_markdown(markdown: &str, fallback: &str) -> String {
    let trimmed = markdown.trim_start_matches('\u{feff}');
    if let Some(rest) = trimmed
        .strip_prefix("---\r\n")
        .or_else(|| trimmed.strip_prefix("---\n"))
    {
        if let Some(end_idx) = rest.find("\n---").or_else(|| rest.find("\r\n---")) {
            let frontmatter = &rest[..end_idx];
            for line in frontmatter.lines() {
                if let Some((key, raw_val)) = line.split_once(':') {
                    if key.trim().eq_ignore_ascii_case("name") {
                        let cleaned = raw_val
                            .trim()
                            .trim_matches('"')
                            .trim_matches('\'')
                            .trim();
                        if !cleaned.is_empty() {
                            return cleaned.to_string();
                        }
                    }
                }
            }
        }
    }
    fallback.to_string()
}

// ─── Marketplace Discovery ───────────────────────────────────────────────────

pub fn source_base_url(source: &SkillMarketSource) -> Result<String, String> {
    let configured = if source.id == "skills-sh"
        && source.api_token.trim().is_empty()
        && source.provider == "skills-sh"
        && source.url.trim().trim_end_matches('/') == SKILLS_SEARCH_API_BASE
    {
        std::env::var("SKILLS_API_URL").unwrap_or_else(|_| source.url.clone())
    } else {
        source.url.clone()
    };
    let url = Url::parse(configured.trim()).map_err(|_| "Invalid marketplace URL")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "Marketplace URL must be an HTTP(S) deployment root without credentials, query or fragment"
                .into(),
        );
    }
    Ok(url.as_str().trim_end_matches('/').into())
}

pub fn resolve_market_installation(
    market: &SkillMarketConfig,
    package: &str,
) -> Result<SkillMarketSource, String> {
    for source in market.sources.iter().filter(|s| s.enabled) {
        let Ok(base) = source_base_url(source) else {
            continue;
        };
        let prefix = format!("{}:{}#", source.provider, base);
        if matches!(source.provider.as_str(), "skillhub" | "skills-sh")
            && package.starts_with(&prefix)
        {
            return Ok(SkillMarketSource {
                url: base,
                ..source.clone()
            });
        }
        // Older clients send an unqualified repository coordinate.
        if source.provider == "skills-sh"
            && !package.starts_with("skillhub:")
            && !package.starts_with("skills-sh:")
        {
            return Ok(SkillMarketSource {
                url: base,
                ..source.clone()
            });
        }
    }
    Err("Marketplace changed or is disabled. Refresh marketplace results and retry.".into())
}

pub async fn fetch_configured_skill_markets(
    market: &SkillMarketConfig,
    query: Option<&str>,
    limit: u32,
) -> SkillMarketResults {
    fetch_configured_skill_markets_for_source(market, query, limit, None).await
}

pub async fn fetch_configured_skill_markets_for_source(
    market: &SkillMarketConfig,
    query: Option<&str>,
    limit: u32,
    source_id: Option<&str>,
) -> SkillMarketResults {
    fetch_configured_skill_markets_filtered(
        market,
        query,
        limit,
        source_id,
        &SkillMarketFilter::default(),
    )
    .await
}

pub async fn fetch_configured_skill_markets_filtered(
    market: &SkillMarketConfig,
    query: Option<&str>,
    limit: u32,
    source_id: Option<&str>,
    filter: &SkillMarketFilter,
) -> SkillMarketResults {
    let sources = match market.selected_sources(source_id) {
        Ok(sources) => sources,
        Err(error) => return SkillMarketResults {
            skills: Vec::new(),
            source_errors: vec![error],
            sources: Vec::new(),
            total: None,
            page: None,
            has_more: None,
        },
    };
    // Expose labels for empty/unavailable sources without serializing config or credentials.
    let labels: Vec<MarketSourceLabel> = market.sources.iter().filter(|s| s.enabled).map(|s| MarketSourceLabel {
        id: s.id.trim().to_owned(),
        name: s.name.clone(),
    }).collect();
    let mut tasks = JoinSet::new();
    for (index, source) in sources.into_iter().cloned().enumerate() {
        let query = query.map(str::to_owned);
        let filter = filter.clone();
        tasks.spawn(async move {
            let result = timeout(
                Duration::from_secs(20),
                fetch_market_source(&source, query.as_deref(), limit, &filter),
            )
            .await
            .unwrap_or_else(|_| Err("Marketplace search timed out".into()));
            (index, source.name, result)
        });
    }
    let mut responses = Vec::new();
    let mut source_errors = Vec::new();
    let mut total_acc: Option<u64> = None;
    let mut has_more_acc: Option<bool> = None;
    let mut page_seen: Option<u32> = filter.page;
    while let Some(result) = tasks.join_next().await {
        match result {
            Ok((index, _, Ok((items, meta)))) => {
                if let Some(t) = meta.total {
                    total_acc = Some(total_acc.unwrap_or(0).saturating_add(t));
                }
                if let Some(hm) = meta.has_more {
                    has_more_acc = Some(has_more_acc.unwrap_or(false) || hm);
                }
                if meta.page.is_some() {
                    page_seen = meta.page;
                }
                responses.push((index, items.into_iter()));
            }
            Ok((_, name, Err(error))) => source_errors.push(format!("{name}: {error}")),
            Err(_) => source_errors.push("Marketplace request task failed".into()),
        }
    }
    responses.sort_by_key(|(index, _)| *index);
    // Interleave sources so the first configured market cannot consume the whole page.
    let mut skills = Vec::new();
    let mut seen = HashSet::new();
    loop {
        let mut received = false;
        for (_, items) in &mut responses {
            if let Some(item) = items.next() {
                received = true;
                if seen.insert(item.install_id.clone()) {
                    skills.push(item);
                }
                if skills.len() >= limit as usize {
                    return SkillMarketResults {
                        skills,
                        source_errors,
                        sources: labels,
                        total: total_acc,
                        page: page_seen,
                        has_more: has_more_acc,
                    };
                }
            }
        }
        if !received {
            break;
        }
    }
    SkillMarketResults {
        skills,
        source_errors,
        sources: labels,
        total: total_acc,
        page: page_seen,
        has_more: has_more_acc,
    }
}

async fn fetch_market_source(
    source: &SkillMarketSource,
    query: Option<&str>,
    limit: u32,
    filter: &SkillMarketFilter,
) -> Result<(Vec<SkillMarketItem>, MarketPageMeta), String> {
    let base = source_base_url(source)?;
    let (mut items, meta) = match source.provider.as_str() {
        "skills-sh" => {
            // skills-sh does not support server-side pagination beyond page 0.
            if filter.page.unwrap_or(0) > 0 {
                (Vec::new(), MarketPageMeta { page: filter.page, has_more: Some(false), ..Default::default() })
            } else {
                let rows = fetch_skills_sh_market(
                    &base,
                    &source.api_token,
                    query.unwrap_or(DEFAULT_MARKET_QUERY),
                    limit,
                )
                .await?;
                (rows, MarketPageMeta::default())
            }
        }
        "skillhub" => {
            let client = SkillHubClient::new(&base, &source.api_token)?;
            let (rows, meta) = client
                .search_with_filter(query.unwrap_or(""), limit, filter)
                .await?;
            let mapped = rows
                .into_iter()
                .map(|item| {
                    let stars = item.stars.unwrap_or(0);
                    let desc = item
                        .one_liner
                        .clone()
                        .or_else(|| item.summary.clone())
                        .unwrap_or_default();
                    Ok(SkillMarketItem {
                        url: client.detail_url(&item.slug)?,
                        install_id: client.installation_id(&item.slug)?,
                        id: item.slug,
                        name: item.display_name,
                        description: desc,
                        source: base.clone(),
                        installs: stars,
                        market_name: None,
                        source_id: None,
                        one_liner: item.one_liner,
                        summary_zh: item.summary_zh,
                        author: item.author,
                        repo: item.repo,
                        stars: item.stars,
                        featured: item.featured,
                        global_rank: item.global_rank,
                        category_rank: item.category_rank,
                        featured_rank: item.featured_rank,
                        rank_tier: item.rank_tier,
                        primary_category: item.primary_category,
                        primary_category_name: item.primary_category_name,
                        sub_category: item.sub_category,
                        sub_category_name: item.sub_category_name,
                        use_case_tags: item.use_case_tags,
                        install_cmd: item.install_cmd,
                        board_rank: item.board_rank,
                    })
                })
                .collect::<Result<Vec<_>, String>>()?;
            (mapped, meta)
        }
        _ => return Err("Unsupported marketplace API format".into()),
    };
    for item in &mut items {
        item.market_name = Some(source.name.clone());
        item.source_id = Some(source.id.trim().to_owned());
        if source.provider == "skills-sh" {
            item.install_id = format!("skills-sh:{base}#{}", item.install_id);
        }
        item.id = format!("{}:{}#{}", source.provider, base, item.id);
    }
    Ok((items, meta))
}

async fn fetch_skills_sh_market(
    api_base: &str,
    api_token: &str,
    query: &str,
    limit: u32,
) -> Result<Vec<SkillMarketItem>, String> {
    let base_url = api_base.trim_end_matches('/');
    let endpoint = format!("{base_url}/api/search");

    let base = reqwest::Url::parse(base_url).map_err(|_| "Invalid marketplace URL")?;
    let client = skillhub::market_client(&base, api_token, Duration::from_secs(15))?;
    let mut request = client
        .get(&endpoint)
        .query(&[("q", query), ("limit", &limit.to_string())]);
    if !api_token.trim().is_empty() {
        request = request.bearer_auth(api_token.trim());
    }
    let response = request
        .send()
        .await
        .map_err(|_| "Could not reach marketplace. Check the URL and network connection.")?;

    if !response.status().is_success() {
        return Err(format!(
            "Skill market request failed with status {}",
            response.status()
        ));
    }

    let payload: SkillSearchApiResponse = skillhub::search_payload(response).await?;

    let mut seen_install_ids: HashSet<String> = HashSet::new();
    let mut items = Vec::new();

    for raw in payload.skills.into_iter().take(limit as usize) {
        let source = raw.source.trim().to_string();
        let install_id = if source.is_empty() {
            if raw.id.contains('@') {
                raw.id.clone()
            } else {
                format!("{}@{}", raw.id, raw.name)
            }
        } else {
            format!("{}@{}", source, raw.name)
        };

        if skillhub::repository_coordinate(&install_id).is_err() || !seen_install_ids.insert(install_id.clone()) {
            continue;
        }

        let item_url = build_safe_skill_page_url(base_url, &raw.id).unwrap_or_default();

        items.push(SkillMarketItem {
            id: raw.id.clone(),
            name: raw.name,
            description: raw.description,
            source,
            installs: raw.installs,
            url: item_url,
            install_id,
            market_name: None,
            source_id: None,
            one_liner: None,
            summary_zh: None,
            author: None,
            repo: None,
            stars: None,
            featured: None,
            global_rank: None,
            category_rank: None,
            featured_rank: None,
            rank_tier: None,
            primary_category: None,
            primary_category_name: None,
            sub_category: None,
            sub_category_name: None,
            use_case_tags: None,
            install_cmd: None,
            board_rank: None,
        });
    }

    // Description enrichment is optional: a slow detail page must not drop a valid list.
    let _ = timeout(
        Duration::from_secs(4),
        fill_market_descriptions(&client, base_url, &mut items),
    )
    .await;

    Ok(items)
}

fn market_description_cache() -> &'static RwLock<BoundedLruMap<String, String>> {
    &MARKET_DESCRIPTION_CACHE
}

async fn fill_market_descriptions(client: &Client, base_url: &str, items: &mut [SkillMarketItem]) {
    let cache = market_description_cache();
    {
        let reader = cache.read().await;
        for item in items.iter_mut() {
            if !item.description.trim().is_empty() {
                continue;
            }
            if let Some(cached) = reader.get(&format!("{base_url}#{}", item.id)) {
                item.description = cached.clone();
            }
        }
    }

    let missing_ids: Vec<String> = items
        .iter()
        .filter(|item| item.description.trim().is_empty())
        .map(|item| item.id.clone())
        .collect();
    if missing_ids.is_empty() {
        return;
    }

    let mut join_set = JoinSet::new();
    let mut fetched = HashMap::new();

    for skill_id in missing_ids {
        let Some(page_url) = build_safe_skill_page_url(base_url, &skill_id) else {
            continue;
        };
        let client_clone = client.clone();
        join_set.spawn(async move {
            let description = fetch_description_from_skill_page(&client_clone, &page_url).await;
            (skill_id, description)
        });
        if join_set.len() >= MARKET_DESC_FETCH_CONCURRENCY {
            if let Some(Ok((skill_id, Some(desc)))) = join_set.join_next().await {
                fetched.insert(skill_id, desc);
            }
        }
    }

    while let Some(result) = join_set.join_next().await {
        if let Ok((skill_id, Some(desc))) = result {
            fetched.insert(skill_id, desc);
        }
    }

    if fetched.is_empty() {
        return;
    }

    {
        let mut writer = cache.write().await;
        for (skill_id, desc) in &fetched {
            writer.insert(format!("{base_url}#{skill_id}"), desc.clone());
        }
    }

    for item in items.iter_mut() {
        if item.description.trim().is_empty() {
            if let Some(desc) = fetched.get(&item.id) {
                item.description = desc.clone();
            }
        }
    }
}

async fn fetch_description_from_skill_page(client: &Client, page_url: &str) -> Option<String> {
    let mut response = timeout(
        Duration::from_secs(MARKET_DESC_FETCH_TIMEOUT_SECS),
        client.get(page_url).send(),
    )
    .await
    .ok()?
    .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let mut buf = Vec::new();
    let read_res = timeout(Duration::from_secs(MARKET_DESC_FETCH_TIMEOUT_SECS), async {
        while let Some(chunk) = response.chunk().await.ok()? {
            let remaining = MARKET_DESC_MAX_HTML_BYTES.saturating_sub(buf.len());
            if remaining == 0 {
                break;
            }
            if chunk.len() >= remaining {
                buf.extend_from_slice(&chunk[..remaining]);
                break;
            }
            buf.extend_from_slice(&chunk);
        }
        Some(())
    })
    .await
    .ok()
    .flatten();
    read_res?;
    let html = String::from_utf8_lossy(&buf);
    extract_description_from_html(&html)
}

pub fn extract_description_from_html(html: &str) -> Option<String> {
    if let Some(prose_index) = html.find("class=\"prose") {
        let scope = &html[prose_index..];
        if let Some(p_start) = scope.find("<p>") {
            let content = &scope[p_start + 3..];
            if let Some(p_end) = content.find("</p>") {
                let raw = &content[..p_end];
                let normalized = normalize_html_text(raw);
                if !normalized.is_empty() {
                    return Some(limit_text_len(&normalized, MARKET_DESC_MAX_LEN));
                }
            }
        }
    }

    if let Some(twitter_desc) = extract_meta_content(html, "twitter:description") {
        let normalized = normalize_html_text(&twitter_desc);
        if is_meaningful_meta_description(&normalized) {
            return Some(limit_text_len(&normalized, MARKET_DESC_MAX_LEN));
        }
    }

    None
}

fn extract_meta_content(html: &str, key: &str) -> Option<String> {
    let needle = format!(r#"<meta name="{key}" content=""#);
    let start = html.find(&needle)? + needle.len();
    let rest = &html[start..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

fn strip_html_tags(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_tag = false;
    for ch in raw.chars() {
        match ch {
            '<' => {
                in_tag = true;
                out.push(' ');
            }
            '>' => {
                in_tag = false;
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out
}

fn normalize_html_text(raw: &str) -> String {
    strip_html_tags(raw)
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_string()
}

fn is_meaningful_meta_description(text: &str) -> bool {
    let lower = text.to_lowercase();
    if lower.is_empty() {
        return false;
    }
    if lower == "discover and install skills for ai agents." {
        return false;
    }
    !lower.starts_with("install the ")
}

fn limit_text_len(text: &str, max_len: usize) -> String {
    if text.chars().count() <= max_len {
        return text.to_string();
    }
    let mut truncated: String = text.chars().take(max_len).collect();
    truncated.push_str("...");
    truncated
}

// ─── Public RPC Entrypoints ──────────────────────────────────────────────────

pub async fn list_skill_market(
    config_store: &ConfigStore,
    query: Option<&str>,
    limit: Option<u32>,
    include_diagnostics: bool,
    source_id: Option<&str>,
) -> Result<Value, String> {
    list_skill_market_filtered(
        config_store,
        query,
        limit,
        include_diagnostics,
        source_id,
        &SkillMarketFilter::default(),
    )
    .await
}

pub async fn list_skill_market_filtered(
    config_store: &ConfigStore,
    query: Option<&str>,
    limit: Option<u32>,
    include_diagnostics: bool,
    source_id: Option<&str>,
    filter: &SkillMarketFilter,
) -> Result<Value, String> {
    let market = load_skill_market_config(config_store).await?;
    let trimmed = query.map(str::trim).filter(|s| !s.is_empty());
    fetch_configured_skill_markets_filtered(
        &market,
        trimmed,
        normalize_market_limit(limit),
        source_id,
        filter,
    )
    .await
    .into_response_value(include_diagnostics)
}

pub async fn search_skill_market(
    config_store: &ConfigStore,
    query: &str,
    limit: Option<u32>,
    include_diagnostics: bool,
    source_id: Option<&str>,
) -> Result<Value, String> {
    search_skill_market_filtered(
        config_store,
        query,
        limit,
        include_diagnostics,
        source_id,
        &SkillMarketFilter::default(),
    )
    .await
}

pub async fn search_skill_market_filtered(
    config_store: &ConfigStore,
    query: &str,
    limit: Option<u32>,
    include_diagnostics: bool,
    source_id: Option<&str>,
    filter: &SkillMarketFilter,
) -> Result<Value, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return SkillMarketResults {
            skills: vec![],
            source_errors: vec![],
            sources: vec![],
            total: Some(0),
            page: Some(0),
            has_more: Some(false),
        }
        .into_response_value(include_diagnostics);
    }
    let market = load_skill_market_config(config_store).await?;
    fetch_configured_skill_markets_filtered(
        &market,
        Some(trimmed),
        normalize_market_limit(limit),
        source_id,
        filter,
    )
    .await
    .into_response_value(include_diagnostics)
}

fn token_fingerprint(token: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(token.trim().as_bytes());
    hex::encode(hasher.finalize())
}

fn source_cache_key(source: &SkillMarketSource, base: &str) -> String {
    format!(
        "{}\0{}\0{}",
        source.id.trim(),
        base,
        token_fingerprint(&source.api_token)
    )
}

fn detail_cache_key(source: &SkillMarketSource, base: &str, slug: &str) -> String {
    format!("{}\0{}", source_cache_key(source, base), slug)
}

fn select_skillhub_source<'a>(
    market: &'a SkillMarketConfig,
    source_id: Option<&str>,
    feature: &str,
) -> Result<&'a SkillMarketSource, String> {
    let sources = market.selected_sources(source_id)?;
    if source_id.is_some() {
        let source = sources
            .into_iter()
            .next()
            .ok_or_else(|| "Selected marketplace is unavailable".to_string())?;
        if source.provider != "skillhub" {
            return Err(format!("Selected marketplace does not support {feature}"));
        }
        return Ok(source);
    }
    sources
        .into_iter()
        .find(|s| s.provider == "skillhub")
        .ok_or_else(|| format!("No enabled SkillHub source supports {feature}"))
}

async fn read_ttl_cache(
    cache: &RwLock<BoundedLruMap<String, (Instant, Value)>>,
    key: &str,
    ttl: Duration,
) -> Option<Value> {
    let reader = cache.read().await;
    let (ts, val) = reader.get(key)?;
    if ts.elapsed() < ttl {
        Some(val.clone())
    } else {
        None
    }
}

async fn write_ttl_cache(
    cache: &RwLock<BoundedLruMap<String, (Instant, Value)>>,
    key: String,
    val: Value,
) {
    let mut writer = cache.write().await;
    writer.insert(key, (Instant::now(), val));
}

pub async fn get_skill_market_categories(
    config_store: &ConfigStore,
    source_id: Option<&str>,
) -> Result<Value, String> {
    let market = load_skill_market_config(config_store).await?;
    let source = select_skillhub_source(&market, source_id, "categories")?;
    let base = source_base_url(source)?;
    let key = source_cache_key(source, &base);
    if let Some(cached) =
        read_ttl_cache(&MARKET_CATEGORIES_CACHE, &key, MARKET_META_CACHE_TTL).await
    {
        return Ok(cached);
    }
    let client = SkillHubClient::new(&base, &source.api_token)?;
    let response = client.fetch_categories().await?;
    let value = serde_json::to_value(response)
        .map_err(|_| "Failed to serialize SkillHub categories".to_string())?;
    write_ttl_cache(&MARKET_CATEGORIES_CACHE, key, value.clone()).await;
    Ok(value)
}

pub async fn get_skill_market_collections(
    config_store: &ConfigStore,
    source_id: Option<&str>,
) -> Result<Value, String> {
    let market = load_skill_market_config(config_store).await?;
    let source = select_skillhub_source(&market, source_id, "collections")?;
    let base = source_base_url(source)?;
    let key = source_cache_key(source, &base);
    if let Some(cached) =
        read_ttl_cache(&MARKET_COLLECTIONS_CACHE, &key, MARKET_META_CACHE_TTL).await
    {
        return Ok(cached);
    }
    let client = SkillHubClient::new(&base, &source.api_token)?;
    let response = client.fetch_collections().await?;
    let has_collections = !response.collections.is_empty();
    let value = serde_json::to_value(response)
        .map_err(|_| "Failed to serialize SkillHub collections".to_string())?;
    if has_collections {
        write_ttl_cache(&MARKET_COLLECTIONS_CACHE, key, value.clone()).await;
    }
    Ok(value)
}

pub async fn get_skill_market_detail(
    config_store: &ConfigStore,
    install_id: &str,
) -> Result<Value, String> {
    let market = load_skill_market_config(config_store).await?;
    let source = resolve_market_installation(&market, install_id)?;
    if source.provider != "skillhub" {
        return Err("Detailed guide is only available for SkillHub marketplace entries".into());
    }
    let base = source_base_url(&source)?;
    let client = SkillHubClient::new(&base, &source.api_token)?;
    let slug = client.slug_from_installation_id(install_id)?;
    let key = detail_cache_key(&source, &base, slug);
    if let Some(cached) =
        read_ttl_cache(&MARKET_DETAIL_CACHE, &key, MARKET_DETAIL_CACHE_TTL).await
    {
        return Ok(cached);
    }
    let response = client.fetch_detail(slug).await?;
    let value = serde_json::to_value(response)
        .map_err(|_| "Failed to serialize SkillHub detail".to_string())?;
    write_ttl_cache(&MARKET_DETAIL_CACHE, key, value.clone()).await;
    Ok(value)
}

fn summarize_command_output(stdout: &str, stderr: &str) -> String {
    let primary = if !stdout.trim().is_empty() {
        stdout.trim()
    } else {
        stderr.trim()
    };
    if primary.is_empty() {
        return "Skill downloaded successfully.".to_string();
    }
    truncate_preview(primary)
}

fn truncate_preview(text: &str) -> String {
    if text.chars().count() <= MAX_OUTPUT_PREVIEW_CHARS {
        return text.to_string();
    }
    let truncated: String = text.chars().take(MAX_OUTPUT_PREVIEW_CHARS).collect();
    format!("{truncated}...")
}

// Never hold a mutex over the installer await; the RAII token is released on
// failure and cancellation. Unrelated skills in the same scope can install.
static BUSY_SKILL_TARGETS: LazyLock<Mutex<HashSet<PathBuf>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

pub(crate) struct SkillTargetGuard {
    root: PathBuf,
    key: PathBuf,
}

impl SkillTargetGuard {
    fn acquire(root: &Path, slug: &str) -> Result<Self, String> {
        validate_slug(slug)?;
        let root = std::path::absolute(root).map_err(|e| e.to_string())?;
        check_native_root(&root)?;
        fs::create_dir_all(&root).map_err(|e| format!("Cannot create skills directory: {e}"))?;
        let root = fs::canonicalize(root).map_err(|e| format!("Cannot resolve skills directory: {e}"))?;
        let key = root.join(slug.to_lowercase());
        if !BUSY_SKILL_TARGETS.lock().unwrap_or_else(|e| e.into_inner()).insert(key.clone()) {
            return Err("Another Skill operation is already in progress for this target".into());
        }
        Ok(Self { root, key })
    }
}

impl Drop for SkillTargetGuard {
    fn drop(&mut self) {
        BUSY_SKILL_TARGETS.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.key);
    }
}

pub(crate) fn lock_skill_target(root: &Path, level: &str, slug: &str) -> Result<SkillTargetGuard, String> {
    if !matches!(level, "project" | "user") {
        return Err("Invalid Skill installation level".into());
    }
    SkillTargetGuard::acquire(root, slug)
}

// Discovery ignores linked native roots. Do not install into one (e.g. a
// .flint/skills junction into an external agent directory).
fn check_native_root(root: &Path) -> Result<(), String> {
    if root.components().any(|c| c == std::path::Component::ParentDir) {
        return Err("Invalid native Skill root".into());
    }
    for path in root.ancestors() {
        match fs::symlink_metadata(path) {
            Ok(meta) if meta.is_dir() && !is_local_link(&meta) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            _ => return Err(format!("Unsafe native Skill directory: {}", path.display())),
        }
    }
    Ok(())
}

struct PrivateDir(PathBuf);

impl PrivateDir {
    fn create(parent: &Path, prefix: &str) -> Result<Self, String> {
        let path = parent.join(format!(".{prefix}-{}", Uuid::new_v4().simple()));
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&path).map_err(|e| format!("Cannot create private Skill directory: {e}"))?;
        Ok(Self(path))
    }
}

impl Drop for PrivateDir {
    fn drop(&mut self) {
        if let Err(e) = fs::remove_dir_all(&self.0) {
            log::warn!("Cannot remove temporary Skill directory {}: {e}", self.0.display());
        }
    }
}

fn is_local_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // FILE_ATTRIBUTE_REPARSE_POINT includes junctions, not just symlinks.
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn local_metadata(path: &Path) -> Result<fs::Metadata, String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|e| format!("Cannot inspect {}: {e}", path.display()))?;
    if is_local_link(&meta) || !(meta.is_dir() || meta.is_file()) {
        return Err(format!(
            "Unsupported link or special file in local Skill: {}",
            path.display()
        ));
    }
    Ok(meta)
}

// Resolve symlinked ancestors even when the final skills directory does not
// exist yet. Do not create it until the overlap check has passed.
fn canonical_install_root(root: &Path) -> Result<PathBuf, String> {
    let absolute = std::path::absolute(root).map_err(|e| e.to_string())?;
    let mut ancestor = absolute.as_path();
    let mut missing = Vec::new();
    loop {
        match fs::symlink_metadata(ancestor) {
            Ok(_) => {
                let mut path = fs::canonicalize(ancestor)
                    .map_err(|e| format!("Cannot resolve {}: {e}", ancestor.display()))?;
                if !path.is_dir() {
                    return Err(format!("Not a Skill directory: {}", path.display()));
                }
                for part in missing.into_iter().rev() {
                    path.push(part);
                }
                return Ok(path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                missing.push(ancestor.file_name().ok_or("Invalid Skill install path")?);
                ancestor = ancestor.parent().ok_or("Missing Skill install root")?;
            }
            Err(e) => return Err(format!("Cannot inspect {}: {e}", ancestor.display())),
        }
    }
}

// Copy the selected skill and its assets, not siblings in the provider tree.
pub(crate) fn copy_skill_tree(src: &Path, dst: &Path) -> Result<(), String> {
    let mut pending = vec![(src.to_path_buf(), dst.to_path_buf())];
    let (mut entries, mut bytes) = (0, 0u64);
    while let Some((from, to)) = pending.pop() {
        for entry in fs::read_dir(&from).map_err(|e| format!("Cannot read {}: {e}", from.display()))? {
            let entry = entry.map_err(|e| e.to_string())?;
            let file_name = entry.file_name();
            let name = file_name.to_str().ok_or("Invalid Skill filename")?;
            if !portable_path_component(name) || reserved_install_metadata(name) {
                return Err(format!("Unsafe or reserved Skill filename: {name}"));
            }
            entries += 1;
            if entries > MAX_FILES {
                return Err("Skill contains too many entries".into());
            }
            let source = entry.path();
            let dest = to.join(name);
            let meta = local_metadata(&source)?;
            if meta.is_dir() {
                fs::create_dir(&dest).map_err(|e| e.to_string())?;
                pending.push((source, dest));
            } else {
                if meta.len() > MAX_EXTRACTED_BYTES - bytes {
                    return Err("Skill exceeds the extracted size limit".into());
                }
                let copied = fs::copy(&source, &dest).map_err(|e| format!("Cannot stage {name}: {e}"))?;
                if copied != meta.len() {
                    return Err(format!("Skill file changed during copy: {name}"));
                }
                bytes += copied;
            }
        }
    }
    Ok(())
}

#[derive(Clone, Copy)]
enum Origin<'a> {
    Local(&'a Path),
    Market(&'a str),
}

struct StagedSkill {
    stage: PrivateDir,
    guard: SkillTargetGuard,
    target: PathBuf,
    receipt: Option<SkillReceipt>,
    name: String,
}

fn stage_skill(
    guard: SkillTargetGuard,
    slug: &str,
    level: Option<&str>,
    origin: Origin<'_>,
    populate: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<StagedSkill, String> {
    validate_slug(slug)?;
    let stage = PrivateDir::create(&guard.root, "skill-stage")?;
    let new = stage.0.join("new");
    fs::create_dir(&new).map_err(|e| e.to_string())?;
    populate(&new)?;
    let md = read_regular_text(&new.join("SKILL.md"), MAX_MANIFEST_BYTES)?;
    if md.trim().is_empty() {
        return Err("Local SKILL.md must not be empty".into());
    }
    let name = match origin {
        Origin::Local(_) => extract_skill_name_from_markdown(&md, slug),
        Origin::Market(_) => crate::extensions::parse_skill_markdown(&md)
            .map_err(|e| format!("Invalid SKILL.md: {e}"))?.0,
    };
    let (installation_id, local_source) = match origin {
        Origin::Local(path) => (None, Some(path.to_owned())),
        Origin::Market(id) => {
            if id.starts_with("skills-sh:") && name != slug {
                return Err(format!("Expected Skill '{slug}', found '{name}' in staged SKILL.md"));
            }
            (Some(id.to_owned()), None)
        }
    };
    let receipt = level.map(|level| SkillReceipt {
        version: 1, level: level.into(), dir_name: slug.into(), installation_id, local_source,
    });
    if let Some(record) = &receipt {
        record.write(&new)?;
    }
    let target = guard.root.join(slug);
    Ok(StagedSkill { stage, guard, target, receipt, name })
}

impl StagedSkill {
    // Publish synchronously after the final await: cancelling during blocking
    // validation/copy can only discard the private stage, never publish it.
    fn publish(self) -> Result<String, String> {
        check_native_root(&self.guard.root)?;
        let new = self.stage.0.join("new");
        let moved = match fs::symlink_metadata(&self.target) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => publish_new_skill(&new, &self.target),
            Err(e) => return Err(format!("Cannot inspect Skill target: {e}")),
            Ok(_) => {
                let same_origin = self.receipt.as_ref().is_some_and(|expected|
                    read_install_receipt(&self.target, &expected.level).as_ref() == Some(expected));
                if !same_origin {
                    return Err("Skill already exists and is not owned by this installation".into());
                }
                replace_local_skill(&new, &self.target)
            }
        };
        moved.map_err(|e| format!("Cannot atomically install {}: {e}", self.target.display()))?;
        Ok(self.name)
    }
}

fn stage_local_skill(source: &Path, root: &Path, level: &str) -> Result<StagedSkill, String> {
    if !local_metadata(source)?.is_dir() {
        return Err("Local Skill source must be a directory".into());
    }
    let src = fs::canonicalize(source).map_err(|e| format!("Cannot resolve local Skill: {e}"))?;
    let slug = sanitize_local_skill_slug(src.file_name().and_then(|s| s.to_str()).unwrap_or("skill"));
    let target = canonical_install_root(root)?.join(&slug);
    if target.starts_with(&src) || src.starts_with(&target) {
        return Err("Local Skill source and install target overlap".into());
    }
    let guard = lock_skill_target(root, level, &slug)?;
    stage_skill(guard, &slug, Some(level), Origin::Local(&src), |stage| copy_skill_tree(&src, stage))
}

/// Synchronous user-level local installation into an explicit native root.
#[cfg(test)]
fn install_local_skill(source: &Path, root: &Path) -> Result<(Vec<String>, String), String> {
    let staged = stage_local_skill(source, root, "user")?;
    let output = format!("Installed skill into {}", staged.target.display());
    Ok((vec![staged.publish()?], output))
}

// fs::rename can replace a directory created after the existence check.
pub(crate) fn publish_new_skill(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "kernel32")]
        unsafe extern "system" { fn MoveFileW(from: *const u16, to: *const u16) -> i32; }
        let wide = |p: &Path| p.as_os_str().encode_wide().chain(Some(0)).collect::<Vec<_>>();
        let (from, to) = (wide(from), wide(to));
        // SAFETY: live NUL-terminated paths under the canonical staging root.
        if unsafe { MoveFileW(from.as_ptr(), to.as_ptr()) } != 0 { Ok(()) }
        else { Err(std::io::Error::last_os_error()) }
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        use std::{ffi::{c_char, c_int, CString}, os::unix::ffi::OsStrExt};
        let from = CString::new(from.as_os_str().as_bytes())?;
        let to = CString::new(to.as_os_str().as_bytes())?;
        #[cfg(target_os = "linux")]
        let rc = {
            unsafe extern "C" {
                fn renameat2(fd: c_int, old: *const c_char, fd2: c_int, new: *const c_char, flags: u32) -> c_int;
            }
            // SAFETY: live C strings, AT_FDCWD and RENAME_NOREPLACE.
            unsafe { renameat2(-100, from.as_ptr(), -100, to.as_ptr(), 1) }
        };
        #[cfg(target_os = "macos")]
        let rc = {
            unsafe extern "C" { fn renamex_np(old: *const c_char, new: *const c_char, flags: u32) -> c_int; }
            // SAFETY: live C strings, RENAME_EXCL.
            unsafe { renamex_np(from.as_ptr(), to.as_ptr(), 4) }
        };
        if rc == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    { Err(std::io::ErrorKind::Unsupported.into()) }
}

// std::fs::rename cannot replace a nonempty directory. Two ordinary renames
// would expose a missing target and could strand the old install on a crash.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn replace_local_skill(staged: &Path, target: &Path) -> std::io::Result<()> {
    use std::{
        ffi::CString,
        os::{raw::c_char, unix::ffi::OsStrExt},
    };
    let new = CString::new(staged.as_os_str().as_bytes())?;
    let old = CString::new(target.as_os_str().as_bytes())?;
    #[cfg(target_os = "linux")]
    let status = {
        unsafe extern "C" {
            fn renameat2(
                fd1: i32,
                path1: *const c_char,
                fd2: i32,
                path2: *const c_char,
                flags: u32,
            ) -> i32;
        }
        // SAFETY: both C strings live across the call; AT_FDCWD and RENAME_EXCHANGE.
        unsafe { renameat2(-100, new.as_ptr(), -100, old.as_ptr(), 2) }
    };
    #[cfg(target_os = "macos")]
    let status = {
        unsafe extern "C" {
            fn renamex_np(path1: *const c_char, path2: *const c_char, flags: u32) -> i32;
        }
        // SAFETY: both C strings live across the call; RENAME_SWAP.
        unsafe { renamex_np(new.as_ptr(), old.as_ptr(), 2) }
    };
    if status == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(windows)]
fn replace_local_skill(staged: &Path, target: &Path) -> std::io::Result<()> {
    use std::{
        ffi::c_void,
        io,
        os::windows::{
            ffi::OsStrExt,
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
        },
        ptr,
    };
    type Handle = *mut c_void;
    #[link(name = "ktmw32")]
    unsafe extern "system" {
        fn CreateTransaction(
            attrs: Handle,
            guid: Handle,
            options: u32,
            level: u32,
            flags: u32,
            timeout: u32,
            description: *const u16,
        ) -> Handle;
        fn CommitTransaction(tx: Handle) -> i32;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileTransactedW(
            from: *const u16,
            to: *const u16,
            progress: Handle,
            data: Handle,
            flags: u32,
            tx: Handle,
        ) -> i32;
    }
    // SAFETY: all optional parameters are null; the returned handle is checked.
    let raw =
        unsafe { CreateTransaction(ptr::null_mut(), ptr::null_mut(), 0, 0, 0, 0, ptr::null()) };
    if raw.is_null() || raw as isize == -1 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: this is the sole owner. Closing the last handle before commit
    // rolls back both moves; volumes without TxF support leave the old tree intact.
    let tx = unsafe { OwnedHandle::from_raw_handle(raw) };
    let wide = |p: &Path| {
        p.as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>()
    };
    let old = wide(&staged.with_file_name("previous"));
    let new = wide(staged);
    let dest = wide(target);
    for (from, to) in [(&dest, &old), (&new, &dest)] {
        // SAFETY: NUL-terminated buffers and transaction handle outlive both moves.
        if unsafe {
            MoveFileTransactedW(
                from.as_ptr(),
                to.as_ptr(),
                ptr::null_mut(),
                ptr::null_mut(),
                0,
                tx.as_raw_handle(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    // SAFETY: the transaction handle is still owned and open.
    if unsafe { CommitTransaction(tx.as_raw_handle()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn replace_local_skill(_: &Path, _: &Path) -> std::io::Result<()> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "atomic Skill directory replacement is unavailable",
    ))
}

fn sanitize_local_skill_slug(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.') {
            out.push(ch);
        } else {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches(['-', '.']);
    if trimmed.is_empty() {
        "skill".to_string()
    } else {
        trimmed.to_string()
    }
}

fn npx_command() -> Result<tokio::process::Command, String> {
    let runtime = RuntimeManager::new().ok();
    let program = runtime.as_ref().and_then(|rm| rm.resolve_command("npx").map(|r| r.command))
        .or_else(|| which::which("npx").ok().map(|p| p.to_string_lossy().into_owned()))
        .ok_or("Command 'npx' is not available. Install Node.js or configure OpenBitFun runtimes.")?;
    let mut command = process_manager::create_tokio_command(program);
    if let Some(path) = runtime.and_then(|rm| rm.merged_path_env(std::env::var("PATH").ok().as_deref())) {
        command.env("PATH", path);
    }
    Ok(command)
}

async fn drain_installer_pipe(mut pipe: impl AsyncRead + Unpin) -> io::Result<Vec<u8>> {
    use tokio::io::AsyncReadExt;
    let mut kept = Vec::new();
    let mut buffer = [0; 8192];
    loop {
        let n = pipe.read(&mut buffer).await?;
        if n == 0 { return Ok(kept); }
        let take = n.min(INSTALL_OUTPUT_BYTES - kept.len());
        kept.extend_from_slice(&buffer[..take]);
        // Even when take == 0, keep draining: closing a pipe or stopping its
        // reader at the cap can break or deadlock a healthy installer.
    }
}

async fn run_skill_installer(
    command: &mut tokio::process::Command,
    deadline: Duration,
) -> Result<String, String> {
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    let (mut child, tree) = crate::extensions::owned_process::spawn_tokio(command)
        .map_err(|e| format!("Failed to start skills installer: {e}"))?;
    let stdout = child.stdout.take().ok_or("Missing skills installer stdout")?;
    let stderr = child.stderr.take().ok_or("Missing skills installer stderr")?;
    // Drain both pipes before reaping: a descendant can retain a pipe after
    // the wrapper exits. Keep the leader PID reserved until EOF or timeout.
    let result = timeout(deadline, async {
        let (stdout, stderr) = tokio::try_join!(drain_installer_pipe(stdout), drain_installer_pipe(stderr))?;
        let status = child.wait().await?;
        Ok::<_, io::Error>((status, stdout, stderr))
    }).await;
    let mut tree = tree;
    tree.terminate().map_err(|e| format!("Cannot terminate skills installer tree: {e}"))?;
    let result = result.map_err(|_| "Skill installer timed out".to_string())
        .and_then(|res| res.map_err(|e| format!("Cannot wait for skills installer: {e}")));
    if result.is_err() {
        let _ = child.start_kill();
        let _ = timeout(Duration::from_secs(2), child.wait()).await;
    }
    let (status, stdout, stderr) = result?;
    let stdout = String::from_utf8_lossy(&stdout);
    let stderr = String::from_utf8_lossy(&stderr);
    if !status.success() {
        let detail = if stderr.trim().is_empty() { &stdout } else { &stderr };
        return Err(format!("Skill installer failed ({status}): {}", truncate_preview(detail.trim())));
    }
    Ok(summarize_command_output(&stdout, &stderr))
}

async fn install_repository_skill(
    root: &Path,
    level: &str,
    installation_id: &str,
    mut command: tokio::process::Command,
    deadline: Duration,
) -> Result<SkillMarketDownloadResult, String> {
    let Some(("skills-sh", coordinate)) = split_market_id(installation_id) else {
        return Err("Invalid repository Skill installation ID".into());
    };
    let (_, slug) = repository_coordinate(coordinate)?;
    let guard = lock_skill_target(root, level, slug)?;
    let sandbox = PrivateDir::create(&std::env::temp_dir(), "flint-skills")?;
    let project = sandbox.0.join("project");
    let home = sandbox.0.join("home");
    let tmp = sandbox.0.join("tmp");
    for dir in [&project, &home, &tmp] {
        fs::create_dir(dir).map_err(|e| format!("Cannot prepare Skill sandbox: {e}"))?;
    }
    command.args(["-y", "skills", "add", coordinate, "-y", "-a", "universal"])
        .current_dir(&project)
        .env("HOME", &home).env("USERPROFILE", &home)
        .env("APPDATA", &home).env("LOCALAPPDATA", &home)
        .env("XDG_CONFIG_HOME", &home).env("XDG_DATA_HOME", &home)
        .env("XDG_STATE_HOME", &home).env("XDG_CACHE_HOME", &home)
        .env("TMPDIR", &tmp).env("TMP", &tmp).env("TEMP", &tmp)
        .env("GIT_TERMINAL_PROMPT", "0");
    // A bounded subprocess preview is not a safe RPC response: it may contain
    // local paths, repository credentials or provider-supplied diagnostics.
    run_skill_installer(&mut command, deadline).await.map_err(|error| {
        if error == "Skill installer timed out" { error } else { "Skill installation failed".into() }
    })?;
    let (id, scope, expected) = (installation_id.to_owned(), level.to_owned(), slug.to_owned());
    let staged = tokio::task::spawn_blocking(move || {
        // Own the sandbox until copy completes, even if the caller cancels.
        let sandbox = sandbox;
        let agents = project.join(".agents");
        let skills = agents.join("skills");
        let selected = skills.join(&expected);
        for dir in [&sandbox.0, &project, &agents, &skills, &selected] {
            if !local_metadata(dir)?.is_dir() {
                return Err(format!("Expected Skill directory: {}", dir.display()));
            }
        }
        stage_skill(guard, &expected, Some(&scope), Origin::Market(&id), |stage|
            copy_skill_tree(&selected, stage))
    }).await.map_err(|e| format!("Skill staging task failed: {e}"))??;
    Ok(SkillMarketDownloadResult {
        package: installation_id.to_owned(),
        level: level.to_owned(),
        installed_skills: vec![staged.publish()?],
        output: "Skill downloaded successfully.".into(),
    })
}


/// Downloads a package into the selected native scope. Discovery is never used
/// as proof of a successful installation or as overwrite authority.
pub async fn download_skill_market(
    config_store: &ConfigStore,
    base_dir: &Path,
    raw_package: &str,
    raw_level: Option<&str>,
    workspace_root: Option<PathBuf>,
    is_remote_workspace: bool,
) -> Result<SkillMarketDownloadResult, String> {
    let package = raw_package.trim().to_owned();
    if package.is_empty() { return Err("Skill package cannot be empty".into()); }
    let level = raw_level.unwrap_or("project").trim().to_ascii_lowercase();
    let root = match level.as_str() {
        "user" => base_dir.join("skills"),
        "project" if is_remote_workspace =>
            return Err("Downloading project skills into remote workspaces is not supported yet".into()),
        "project" => workspace_root.ok_or("No workspace open, cannot add project-level Skill")?
            .join(".flint").join("skills"),
        _ => return Err("Invalid Skill installation level".into()),
    };

    let local_src = PathBuf::from(&package);
    let scope = level.clone();
    let staged = if !package.starts_with("skillhub:") && !package.starts_with("skills-sh:") && local_src.is_dir() {
        tokio::task::spawn_blocking(move || stage_local_skill(&local_src, &root, &scope))
            .await.map_err(|e| format!("Local Skill staging failed: {e}"))??
    } else {
        let market = load_skill_market_config(config_store).await?;
        let source = resolve_market_installation(&market, &package)?;
        if source.provider == "skills-sh" {
            let prefix = format!("skills-sh:{}#", source.url);
            let coordinate = package.strip_prefix(&prefix).unwrap_or(&package);
            repository_coordinate(coordinate)?;
            return install_repository_skill(&root, &level, &format!("{prefix}{coordinate}"),
                npx_command()?, INSTALL_TIMEOUT).await;
        }
        let client = SkillHubClient::new(&source.url, &source.api_token)?;
        let slug = client.slug_from_installation_id(&package)?.to_owned();
        let guard = lock_skill_target(&root, &level, &slug)?;
        let bytes = client.download(&slug).await?;
        let origin = package.clone();
        tokio::task::spawn_blocking(move || {
            let files = unpack_skillhub_package(&bytes)?;
            stage_skillhub(guard, &slug, &files, &origin, Some(&scope))
        }).await.map_err(|e| format!("SkillHub staging failed: {e}"))??
    };
    Ok(SkillMarketDownloadResult {
        package, level, installed_skills: vec![staged.publish()?],
        output: "Skill installed successfully.".into(),
    })
}


#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};

    fn make_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let opts = zip::write::SimpleFileOptions::default();
        for (name, bytes) in entries {
            writer.start_file(*name, opts).unwrap();
            writer.write_all(bytes).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    fn make_temp_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("flint-{prefix}-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).expect("create temp dir");
        // macOS temp_dir() may start with /var (a symlink to /private/var).
        dunce::canonicalize(dir).expect("canonical test root")
    }

    fn manifest(name: &str, revision: &str) -> String {
        format!("---\nname: {name}\ndescription: Offline fixture\n---\n{revision}\n")
    }

    #[test]
    fn local_skill_rejects_overlapping_paths_before_creating_target_root() {
        let tmp = make_temp_dir("local-overlap");
        let src = tmp.join("demo");
        fs::create_dir(&src).unwrap();
        fs::write(src.join("SKILL.md"), "# demo").unwrap();
        let root = src.join("not-created/skills");
        assert!(install_local_skill(&src, &root)
            .unwrap_err()
            .contains("overlap"));
        assert!(!src.join("not-created").exists());
        assert!(install_local_skill(&src, &tmp)
            .unwrap_err()
            .contains("overlap"));
        fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn local_skill_requires_readable_staged_manifest_and_never_publishes_partial_copy() {
        let tmp = make_temp_dir("local-staging");
        let src = tmp.join("demo");
        let root = tmp.join("install");
        fs::create_dir(&src).unwrap();
        fs::write(src.join("asset"), "copied only to stage").unwrap();
        let target = root.join("demo");
        assert!(install_local_skill(&src, &root)
            .unwrap_err()
            .contains("SKILL.md"));
        assert!(!target.exists());
        fs::write(src.join("SKILL.md"), [0xff]).unwrap();
        assert!(install_local_skill(&src, &root)
            .unwrap_err()
            .contains("SKILL.md"));
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        fs::create_dir(&target).unwrap();
        fs::write(target.join("SKILL.md"), "# original").unwrap();
        assert!(install_local_skill(&src, &root).is_err());
        assert_eq!(
            fs::read_to_string(target.join("SKILL.md")).unwrap(),
            "# original"
        );
        assert!(!target.join("asset").exists());
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        fs::remove_dir_all(tmp).unwrap();
    }

    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    #[test]
    fn local_skill_replaces_whole_tree_and_failed_publication_preserves_target() {
        let tmp = make_temp_dir("local-replace");
        let src = tmp.join("demo");
        let root = tmp.join("skills");
        fs::create_dir(&src).unwrap();
        fs::write(src.join("SKILL.md"), manifest("demo", "first")).unwrap();
        fs::write(src.join("obsolete"), "old").unwrap();
        install_local_skill(&src, &root).unwrap();
        let target = root.join("demo");
        fs::remove_file(src.join("obsolete")).unwrap();
        fs::create_dir(src.join("nested")).unwrap();
        fs::write(src.join("nested/asset"), "new").unwrap();
        fs::write(src.join("SKILL.md"), manifest("updated", "second")).unwrap();
        let (names, _) = install_local_skill(&src, &root).unwrap();
        assert_eq!(names, ["updated"]);
        assert!(!target.join("obsolete").exists());
        assert_eq!(fs::read(target.join("nested/asset")).unwrap(), b"new");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);

        // On Windows the first transacted move can succeed; the second fails.
        assert!(replace_local_skill(&tmp.join("missing"), &target).is_err());
        assert!(target.join("SKILL.md").is_file());
        assert!(!tmp.join("previous").exists());
        fs::remove_dir_all(tmp).unwrap();
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn local_skill_refuses_directory_link_cycle_and_aliased_destination() {
        let tmp = make_temp_dir("local-links");
        let src = tmp.join("demo");
        let root = tmp.join("skills");
        fs::create_dir(&src).unwrap();
        fs::write(src.join("SKILL.md"), "# linked").unwrap();
        let make_link = |link: &Path| {
            #[cfg(unix)]
            std::os::unix::fs::symlink(&src, link).unwrap();
            #[cfg(windows)]
            assert!(process_manager::create_command("cmd.exe")
                .args(["/d", "/c", "mklink", "/j"])
                .arg(link)
                .arg(&src)
                .output()
                .unwrap()
                .status
                .success());
        };
        let alias = tmp.join("alias");
        make_link(&alias);
        assert!(install_local_skill(&src, &alias.join("missing"))
            .unwrap_err()
            .contains("overlap"));
        assert!(!src.join("missing").exists());
        make_link(&src.join("loop"));
        assert!(install_local_skill(&src, &root)
            .unwrap_err()
            .contains("link"));
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        fs::remove_dir_all(tmp).unwrap();
    }

    const NPX_FIXTURE_DIR: &str = "FLINT_TEST_NPX_FIXTURE_DIR";
    const NPX_LISTENER: &str = "FLINT_TEST_NPX_LISTENER";
    const NPX_FIXTURE_ARGS: [&str; 4] = [
        "--exact",
        "skill_market_bridge::tests::offline_npx_cli",
        "--ignored",
        "--nocapture",
    ];

    // Re-enter this test executable rather than invoking Node, npm or a registry.
    // The controlling directory and all fixture state are private to one test.
    #[test]
    #[ignore = "subprocess fixture for the repository installer tests"]
    fn offline_npx_cli() {
        let Some(dir) = std::env::var_os(NPX_FIXTURE_DIR) else {
            return;
        };
        let dir = fs::canonicalize(dir).unwrap();
        if std::env::var_os(NPX_LISTENER).is_some() {
            let socket = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
            fs::write(dir.join("port.tmp"), socket.local_addr().unwrap().to_string()).unwrap();
            fs::rename(dir.join("port.tmp"), dir.join("port")).unwrap();
            // Bound the lifetime of a leaked fixture even on a failed assertion.
            std::thread::sleep(Duration::from_secs(45));
            return;
        }

        let mode = fs::read_to_string(dir.join("mode")).unwrap();
        match mode.as_str() {
            "tree" => {
                let status = process_manager::create_command(std::env::current_exe().unwrap())
                    .args(NPX_FIXTURE_ARGS)
                    .env(NPX_LISTENER, "1")
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .unwrap();
                assert!(status.success());
                return;
            }
            "gated" => {
                // A second invocation while the gate is held is observable even
                // if it fails later for an unrelated reason.
                fs::OpenOptions::new()
                    .append(true)
                    .create(true)
                    .open(dir.join("entered"))
                    .unwrap()
                    .write_all(b"+")
                    .unwrap();
                let start = std::time::Instant::now();
                while !dir.join("release").is_file() {
                    assert!(start.elapsed() < Duration::from_secs(30), "gate never released");
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
            "flood" | "flood-error" => {
                // Alternate writes: reading stdout to EOF before draining stderr
                // (or ceasing to drain at the retention cap) deadlocks this CLI.
                let mut stdout = std::io::stdout().lock();
                let mut stderr = std::io::stderr().lock();
                for _ in 0..256 {
                    stdout.write_all(&[b'O'; 8192]).unwrap();
                    stderr.write_all(&[b'E'; 8192]).unwrap();
                }
                stdout.flush().unwrap();
                stderr.flush().unwrap();
                if mode == "flood-error" {
                    std::process::exit(23);
                }
                return;
            }
            "install" => {}
            _ => panic!("unknown fake npx mode: {mode}"),
        }

        // libtest consumes its switches before '--'; inspect the real npx argv.
        let args: Vec<_> = std::env::args_os()
            .skip_while(|s| s != "--")
            .skip(1)
            .map(|s| s.into_string().unwrap())
            .collect();
        assert_eq!(args, ["-y", "skills", "add", "org/repo@demo", "-y", "-a", "universal"]);
        // Never write outside the test temp area if the command lost its staged cwd.
        let cwd = fs::canonicalize(".").unwrap();
        let home = fs::canonicalize(std::env::var_os("HOME").unwrap()).unwrap();
        let temp = dir.parent().unwrap();
        assert!(cwd.starts_with(temp) && cwd != temp);
        assert!(home.starts_with(temp) && home != temp);
        let staged = cwd.join(".agents/skills/demo");
        fs::create_dir_all(&staged).unwrap();
        fs::copy(dir.join("SKILL.md"), staged.join("SKILL.md")).unwrap();
    }

    fn fixture_npx(dir: &Path) -> tokio::process::Command {
        let mut cmd = process_manager::create_tokio_command(std::env::current_exe().unwrap());
        cmd.args(NPX_FIXTURE_ARGS).arg("--").env(NPX_FIXTURE_DIR, dir);
        cmd
    }

    #[tokio::test]
    async fn repository_installer_drains_and_bounds_both_streams() {
        let dir = PrivateDir(make_temp_dir("npx-flood"));
        for mode in ["flood", "flood-error"] {
            fs::write(dir.0.join("mode"), mode).unwrap();
            let result = run_skill_installer(&mut fixture_npx(&dir.0), Duration::from_secs(10)).await;
            let preview = if mode == "flood" { result.unwrap() } else { result.unwrap_err() };
            assert!(preview.contains(if mode == "flood" { "OOOO" } else { "EEEE" }));
            assert!(preview.ends_with("...") && preview.len() < MAX_OUTPUT_PREVIEW_CHARS + 128);
        }
    }

    #[tokio::test]
    async fn repository_installer_timeout_releases_descendant_port() {
        let dir = PrivateDir(make_temp_dir("npx-tree"));
        fs::write(dir.0.join("mode"), "tree").unwrap();
        let error = run_skill_installer(&mut fixture_npx(&dir.0), Duration::from_secs(4)).await.unwrap_err();
        assert!(error.contains("timed out"), "{error}");
        let port = fs::read_to_string(dir.0.join("port")).expect("listener must have started");
        timeout(Duration::from_secs(3), async {
            while std::net::TcpListener::bind(&port).is_err() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }).await.expect("descendant retained its listener");
    }

    #[tokio::test]
    async fn repository_installer_rejects_duplicate_and_records_origin() {
        let dir = PrivateDir(make_temp_dir("npx-gated"));
        let root = dir.0.join("skills");
        let id = "skills-sh:https://skills.example.test#org/repo@demo";
        fs::write(dir.0.join("mode"), "gated").unwrap();
        fs::write(dir.0.join("SKILL.md"), manifest("demo", "v1")).unwrap();
        let install = || install_repository_skill(&root, "project", id, fixture_npx(&dir.0), Duration::from_secs(12));
        let (first, ()) = tokio::join!(install(), async {
            timeout(Duration::from_secs(5), async {
                while !dir.0.join("entered").exists() { tokio::time::sleep(Duration::from_millis(20)).await; }
            }).await.expect("installer did not enter");
            assert!(install().await.err().expect("duplicate accepted").contains("in progress"));
            fs::write(dir.0.join("release"), b"").unwrap();
        });
        let first = first.unwrap();
        assert_eq!(first.installed_skills, ["demo"]);
        assert_eq!(first.output, "Skill downloaded successfully.");
        assert_eq!(fs::read(dir.0.join("entered")).unwrap(), b"+");
        let receipt = read_install_receipt(&root.join("demo"), "project").unwrap();
        assert_eq!(receipt.installation_id.as_deref(), Some(id));
    }

    #[test]
    fn extract_description_prefers_prose_and_filters_generic_meta() {
        let html_prose = r#"<div class="prose max-w-none"><p>Automate <strong>Rust</strong> builds &amp; tests.</p></div>"#;
        assert_eq!(
            extract_description_from_html(html_prose).as_deref(),
            Some("Automate Rust builds & tests.")
        );

        let html_meta = r#"<meta name="twitter:description" content="Lint markdown documents cleanly.">"#;
        assert_eq!(
            extract_description_from_html(html_meta).as_deref(),
            Some("Lint markdown documents cleanly.")
        );

        let html_generic = r#"<meta name="twitter:description" content="Discover and install skills for AI agents.">"#;
        assert_eq!(extract_description_from_html(html_generic), None);

        let html_install_prefix = r#"<meta name="twitter:description" content="Install the foo skill.">"#;
        assert_eq!(extract_description_from_html(html_install_prefix), None);
    }

    #[test]
    fn unpack_and_install_skillhub_package_validates_safety_and_origin() {
        let valid_zip = make_zip(&[
            (
                "SKILL.md",
                b"---\nname: \"rust-reviewer\"\ndescription: \"Reviews Rust code\"\n---\n\n# Rust Reviewer\n",
            ),
            ("scripts/check.sh", b"#!/bin/sh\necho ok\n"),
        ]);
        let pkg = unpack_skillhub_package(&valid_zip).expect("valid zip should unpack");
        assert_eq!(
            extract_skill_name_from_markdown(pkg.markdown().unwrap(), "fallback"),
            "rust-reviewer"
        );

        // Missing SKILL.md rejected
        let missing_md = make_zip(&[("README.md", b"hello")]);
        assert!(unpack_skillhub_package(&missing_md)
            .unwrap_err()
            .contains("SKILL.md"));

        // Path traversal rejected
        let traversal = make_zip(&[("../evil.txt", b"bad"), ("SKILL.md", b"# x")]);
        assert!(unpack_skillhub_package(&traversal)
            .unwrap_err()
            .contains("Unsafe path"));

        // Reserved origin file inside package rejected
        let reserved = make_zip(&[
            ("SKILL.md", b"# x"),
            (SKILLHUB_ORIGIN_FILE, b"{\"version\":1}"),
        ]);
        assert!(unpack_skillhub_package(&reserved)
            .unwrap_err()
            .contains("reserved"));

        // Install & no-overwrite guard
        let tmp = make_temp_dir("skillhub-install");
        let skills_root = tmp.join("skills");
        let origin = "skillhub:https://hub.example.com#team--rust-reviewer";
        install_skillhub_package(&skills_root, "team--rust-reviewer", &pkg, origin)
            .expect("install should succeed");
        let installed_dir = skills_root.join("team--rust-reviewer");
        assert!(installed_dir.join("SKILL.md").is_file());
        assert_eq!(
            read_skillhub_installation_source(&installed_dir).as_deref(),
            Some(origin)
        );
        // The create-only compatibility entry point retains its v1 origin marker.
        // Second install must fail without overwriting
        assert!(
            install_skillhub_package(&skills_root, "team--rust-reviewer", &pkg, origin)
                .unwrap_err()
                .contains("already exists")
        );
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn resolve_market_installation_matches_enabled_sources_and_legacy_coordinates() {
        let cfg = SkillMarketConfig {
            sources: vec![
                SkillMarketSource {
                    id: "hub-1".into(),
                    name: "Corp Hub".into(),
                    provider: "skillhub".into(),
                    url: "https://hub.example.com/sub".into(),
                    enabled: true,
                    api_token: "tok".into(),
                },
                SkillMarketSource {
                    id: "skills-sh".into(),
                    name: "skills.sh".into(),
                    provider: "skills-sh".into(),
                    url: "https://skills.example.test".into(),
                    enabled: true,
                    api_token: String::new(),
                },
            ],
            default_sources_version: None,
        };

        let hub_sel = resolve_market_installation(&cfg, "skillhub:https://hub.example.com/sub#a--b")
            .expect("should match skillhub");
        assert_eq!(hub_sel.provider, "skillhub");

        let sh_sel = resolve_market_installation(
            &cfg,
            "skills-sh:https://skills.example.test#owner/repo@my-skill",
        )
        .expect("should match qualified skills-sh");
        assert_eq!(sh_sel.provider, "skills-sh");

        let legacy_sel = resolve_market_installation(&cfg, "owner/repo@my-skill")
            .expect("should match unqualified coordinate");
        assert_eq!(legacy_sel.provider, "skills-sh");

        assert!(resolve_market_installation(&cfg, "skillhub:https://other.example.com#a--b").is_err());
    }

    #[tokio::test]
    async fn invalid_configuration_never_enables_public_sources() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("app.json");
        for raw in ["{", r#"{"app":{"skill_market":{"sources":"invalid"}}}"#] {
            fs::write(&path, raw).unwrap();
            let store = ConfigStore::new(path.clone());
            assert!(load_skill_market_config(&store).await.is_err());
        }
        fs::write(&path, r#"{"app":{"skillMarket":{"sources":[]}}}"#).unwrap();
        let store = ConfigStore::new(path);
        assert!(load_skill_market_config(&store).await.unwrap().sources.is_empty());
        let events = crate::DaemonEventBus::new(16);
        store.set_path("app.language", serde_json::json!("en-US"), &events).await.unwrap();
        assert!(load_skill_market_config(&store).await.unwrap().sources.is_empty());
    }

    #[tokio::test]
    async fn legacy_single_skills_sh_config_migrates_with_kejike_and_respects_opt_out() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("app.json");

        fs::write(
            &path,
            r#"{"app":{"skill_market":{"sources":[{"id":"skills-sh","name":"skills.sh","provider":"skills-sh","url":"https://skills.sh","enabled":true,"api_token":""}]}}}"#,
        )
        .unwrap();
        let store = ConfigStore::new(path.clone());
        let raw_view = store.get_path(Some("app.skill_market")).await.unwrap();
        assert_eq!(raw_view["sources"].as_array().unwrap().len(), 2);
        assert_eq!(raw_view["sources"][0]["id"], "kejike-skill");
        assert_eq!(raw_view["sources"][1]["id"], "skills-sh");
        assert_eq!(raw_view["default_sources_version"], 1);
        let cfg = load_skill_market_config(&store).await.unwrap();
        assert_eq!(cfg.sources.len(), 2);
        assert_eq!(cfg.sources[0].id, "kejike-skill");

        fs::write(
            &path,
            r#"{"app":{"skill_market":{"default_sources_version":1,"sources":[{"id":"skills-sh","name":"skills.sh","provider":"skills-sh","url":"https://skills.sh","enabled":true,"api_token":""}]}}}"#,
        )
        .unwrap();
        let opted_out_store = ConfigStore::new(path);
        let opted_out_raw = opted_out_store
            .get_path(Some("app.skill_market"))
            .await
            .unwrap();
        assert_eq!(opted_out_raw["sources"].as_array().unwrap().len(), 1);
        assert_eq!(opted_out_raw["sources"][0]["id"], "skills-sh");
        let opted_out_cfg = load_skill_market_config(&opted_out_store).await.unwrap();
        assert_eq!(opted_out_cfg.sources.len(), 1);
        assert_eq!(opted_out_cfg.sources[0].id, "skills-sh");
    }

    #[tokio::test]
    async fn skill_market_discovery_and_skillhub_download_work_against_mock_servers() {
        let zip_bytes = make_zip(&[(
            "SKILL.md",
            b"---\nname: \"deploy-helper\"\ndescription: \"Helps deploy\"\n---\n\n# Deploy\n",
        )]);

        let sh_requests = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let sh_count = sh_requests.clone();
        let app = axum::Router::new()
            .route(
                "/api/search",
                axum::routing::get(move || async move {
                    sh_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    axum::Json(serde_json::json!({
                        "skills": [{
                            "id": "acme/tools/lint",
                            "name": "lint",
                            "description": "Fast linter",
                            "source": "acme/tools",
                            "installs": 42
                        }]
                    }))
                }),
            )
            .route(
                "/api/v1/search",
                axum::routing::get(|| async {
                    axum::Json(serde_json::json!({
                        "results": [{
                            "slug": "ops--deploy-helper",
                            "displayName": "Deploy Helper",
                            "summary": "Deploys cleanly"
                        }]
                    }))
                }),
            )
            .route(
                "/api/v1/skills/ops/deploy-helper/download",
                axum::routing::get({
                    let bytes = zip_bytes.clone();
                    move || {
                        let bytes = bytes.clone();
                        async move { bytes }
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base_url = format!("http://{addr}");
        let tmp = make_temp_dir("skill-market-e2e");
        let cfg_store = ConfigStore::new(tmp.join("app.json"));
        let events = crate::DaemonEventBus::new(16);
        cfg_store
            .set_path(
                "app.skill_market",
                serde_json::json!({
                    "sources": [
                        {
                            "id": "mock-skills-sh",
                            "name": "Mock Skills.sh",
                            "provider": "skills-sh",
                            "url": base_url,
                            "enabled": true,
                            "api_token": ""
                        },
                        {
                            "id": "mock-hub",
                            "name": "Mock SkillHub",
                            "provider": "skillhub",
                            "url": base_url,
                            "enabled": true,
                            "api_token": "secret"
                        }
                    ]
                }),
                &events,
            )
            .await
            .unwrap();

        // 1. Discovery interleaves both markets and populates sourceId
        let diag = list_skill_market(&cfg_store, Some("deploy"), Some(10), true, None)
            .await
            .expect("list_skill_market should succeed");
        assert_eq!(diag["sourceErrors"].as_array().unwrap().len(), 0);
        assert_eq!(diag["sources"], serde_json::json!([
            {"id": "mock-skills-sh", "name": "Mock Skills.sh"},
            {"id": "mock-hub", "name": "Mock SkillHub"},
        ]));
        assert!(!diag.to_string().contains("secret"));
        let unavailable = search_skill_market(&cfg_store, "deploy", Some(10), true, Some("gone"))
            .await.unwrap();
        assert_eq!(unavailable["skills"], serde_json::json!([]));
        assert_eq!(unavailable["sourceErrors"].as_array().unwrap().len(), 1);
        let skills = diag["skills"].as_array().unwrap();
        assert_eq!(skills.len(), 2);
        assert_eq!(skills[0]["marketName"], "Mock Skills.sh");
        assert_eq!(skills[0]["sourceId"], "mock-skills-sh");
        assert_eq!(skills[1]["marketName"], "Mock SkillHub");
        assert_eq!(skills[1]["sourceId"], "mock-hub");
        let hub_install_id = skills[1]["installId"].as_str().unwrap().to_string();
        assert_eq!(
            hub_install_id,
            format!("skillhub:{base_url}#ops--deploy-helper")
        );

        // 1b. Filtering by sourceId returns only the requested source
        let hub_only =
            list_skill_market(&cfg_store, Some("deploy"), Some(10), true, Some("mock-hub"))
                .await
                .expect("filtered list_skill_market should succeed");
        let hub_skills = hub_only["skills"].as_array().unwrap();
        assert_eq!(hub_skills.len(), 1);
        assert_eq!(hub_skills[0]["sourceId"], "mock-hub");
        assert_eq!(hub_skills[0]["marketName"], "Mock SkillHub");

        // Filtering response rows alone would still leak the scoped query.
        assert_eq!(sh_requests.load(std::sync::atomic::Ordering::SeqCst), 1);
        let sh_only = search_skill_market(
            &cfg_store,
            "deploy",
            Some(10),
            true,
            Some("mock-skills-sh"),
        )
        .await
        .expect("filtered search_skill_market should succeed");
        let sh_skills = sh_only["skills"].as_array().unwrap();
        assert_eq!(sh_skills.len(), 1);
        assert_eq!(sh_skills[0]["sourceId"], "mock-skills-sh");
        assert_eq!(sh_skills[0]["marketName"], "Mock Skills.sh");
        assert_eq!(sh_requests.load(std::sync::atomic::Ordering::SeqCst), 2);

        // 2. Empty search query short-circuits cleanly
        let empty = search_skill_market(&cfg_store, "   ", Some(10), false, None)
            .await
            .expect("empty search returns []");
        assert_eq!(empty, serde_json::json!([]));

        // 3. SkillHub download installs the real ZIP into project .flint/skills
        let ws_root = tmp.join("workspace");
        fs::create_dir_all(&ws_root).unwrap();
        let dl = download_skill_market(
            &cfg_store,
            &tmp,
            &hub_install_id,
            Some("project"),
            Some(ws_root.clone()),
            false,
        )
        .await
        .expect("SkillHub download should succeed");
        assert_eq!(dl.installed_skills, vec!["deploy-helper".to_string()]);
        assert!(ws_root
            .join(".flint")
            .join("skills")
            .join("ops--deploy-helper")
            .join("SKILL.md")
            .is_file());
        assert_eq!(
            read_skillhub_installation_source(
                &ws_root.join(".flint").join("skills").join("ops--deploy-helper")
            )
            .as_deref(),
            Some(hub_install_id.as_str())
        );

        let installed_dir = ws_root.join(".flint/skills/ops--deploy-helper");
        assert!(installed_dir.join(SKILL_RECEIPT_FILE).is_file());
        assert_eq!(
            read_install_receipt(&installed_dir, "project")
                .expect("scoped download must record provenance")
                .installation_id
                .as_deref(),
            Some(hub_install_id.as_str())
        );
        assert!(read_install_receipt(&installed_dir, "user").is_none());
        server.abort();
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn security_skill_page_url_rejects_traversal_userinfo_query_fragment_and_origin_escape() {
        let base = "https://skills.sh";
        assert_eq!(
            build_safe_skill_page_url(base, "acme/tools/lint").as_deref(),
            Some("https://skills.sh/acme/tools/lint")
        );
        for bad_id in [
            "",
            "../admin",
            "acme/../secret",
            "owner/repo@evil.com",
            "acme/lint?redirect=http://127.0.0.1",
            "acme/lint#frag",
            "acme\\lint",
            "https://evil.com/x",
            "acme//lint",
            "acme/./lint",
            "acme/lint\nHeader: x",
        ] {
            assert!(
                build_safe_skill_page_url(base, bad_id).is_none(),
                "expected None for bad skill id={bad_id:?}"
            );
        }
    }

    #[tokio::test]
    async fn security_fetch_description_caps_oversized_response_without_oom() {
        // Serve a 768 KiB page whose description is near the top and whose tail exceeds 512 KiB.
        let big_body = format!(
            "<html><body><div class=\"prose\"><p>Bounded description</p></div>{}</body></html>",
            "x".repeat(768 * 1024)
        );
        let app = axum::Router::new().route(
            "/acme/huge",
            axum::routing::get({
                let body = big_body.clone();
                move || {
                    let body = body.clone();
                    async move { body }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base = Url::parse(&format!("http://{addr}")).unwrap();
        let client = skillhub::market_client(&base, "", Duration::from_secs(5)).unwrap();
        let url = format!("http://{addr}/acme/huge");
        let desc = fetch_description_from_skill_page(&client, &url).await;
        assert_eq!(desc.as_deref(), Some("Bounded description"));

        // When the prose tag only appears past the 512 KiB cutoff, the capped reader stops early and returns None.
        let tail_only = format!(
            "<html><body>{}<div class=\"prose\"><p>Past limit</p></div></body></html>",
            "y".repeat(MARKET_DESC_MAX_HTML_BYTES + 16 * 1024)
        );
        let app2 = axum::Router::new().route(
            "/acme/tail",
            axum::routing::get({
                let body = tail_only.clone();
                move || {
                    let body = body.clone();
                    async move { body }
                }
            }),
        );
        let listener2 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr2 = listener2.local_addr().unwrap();
        let server2 = tokio::spawn(async move {
            let _ = axum::serve(listener2, app2).await;
        });
        let desc2 =
            fetch_description_from_skill_page(&client, &format!("http://{addr2}/acme/tail")).await;
        assert!(desc2.is_none(), "content past 512 KiB cutoff must not be read");

        server.abort();
        server2.abort();
    }

    #[tokio::test]
    async fn market_description_cache_enforces_lru_capacity_cap() {
        let mut cache = BoundedLruMap::new(MARKET_DESCRIPTION_CACHE_CAPACITY);
        for idx in 0..(MARKET_DESCRIPTION_CACHE_CAPACITY + 64) {
            cache.insert(format!("https://skills.sh#skill-{idx}"), format!("desc-{idx}"));
        }
        assert_eq!(cache.len(), MARKET_DESCRIPTION_CACHE_CAPACITY);
        assert!(
            cache.get("https://skills.sh#skill-0").is_none(),
            "oldest entries beyond cap must be evicted"
        );
        assert_eq!(
            cache.get(&format!(
                "https://skills.sh#skill-{}",
                MARKET_DESCRIPTION_CACHE_CAPACITY + 63
            )),
            Some(&format!("desc-{}", MARKET_DESCRIPTION_CACHE_CAPACITY + 63))
        );

        // Verify global static cache is initialized with the bounded LRU map and round-trips.
        let key = format!("test-cap-{}", Uuid::new_v4());
        {
            let mut writer = market_description_cache().write().await;
            writer.insert(key.clone(), "cached-summary".to_string());
        }
        {
            let reader = market_description_cache().read().await;
            assert_eq!(reader.get(&key).map(String::as_str), Some("cached-summary"));
        }
        {
            let mut writer = market_description_cache().write().await;
            writer.remove(&key);
        }
    }

    #[test]
    fn token_fingerprint_and_cache_keys_isolate_source_base_token_and_slug() {
        let src_a = SkillMarketSource {
            id: "hub-a".into(),
            name: "Hub A".into(),
            provider: "skillhub".into(),
            url: "https://hub.example.test".into(),
            enabled: true,
            api_token: "token-1".into(),
        };
        let src_a_rotated = SkillMarketSource {
            api_token: "token-2".into(),
            ..src_a.clone()
        };
        let src_b = SkillMarketSource {
            id: "hub-b".into(),
            ..src_a.clone()
        };
        let base = "https://hub.example.test";
        let key_a = source_cache_key(&src_a, base);
        let key_a_rot = source_cache_key(&src_a_rotated, base);
        let key_b = source_cache_key(&src_b, base);
        assert_ne!(key_a, key_a_rot);
        assert_ne!(key_a, key_b);
        assert!(!key_a.contains("token-1"));
        assert_ne!(
            detail_cache_key(&src_a, base, "org--one"),
            detail_cache_key(&src_a, base, "org--two")
        );
        assert_ne!(
            detail_cache_key(&src_a, base, "org--one"),
            detail_cache_key(&src_a_rotated, base, "org--one")
        );
    }

    #[tokio::test]
    async fn skill_market_v3_filters_pagination_and_token_bound_ttl_cache() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        let cat_hits = Arc::new(AtomicUsize::new(0));
        let col_hits = Arc::new(AtomicUsize::new(0));
        let detail_hits = Arc::new(AtomicUsize::new(0));

        let cat_hits_route = cat_hits.clone();
        let col_hits_route = col_hits.clone();
        let detail_hits_route = detail_hits.clone();
        let app = axum::Router::new()
            .route(
                "/api/v1/rankings",
                axum::routing::get(|| async {
                    axum::Json(serde_json::json!({
                        "results": [{
                            "slug": "ops--ranked",
                            "displayName": "Ranked Helper",
                            "oneLiner": "Top ranked",
                            "stars": 500,
                            "featured": true,
                            "boardRank": 1
                        }],
                        "total": 2,
                        "page": 1,
                        "hasMore": true
                    }))
                }),
            )
            .route(
                "/api/v1/categories",
                axum::routing::get(move || {
                    let hits = cat_hits_route.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        axum::Json(serde_json::json!({
                            "stats": { "total": 2, "featured": 1 },
                            "categories": [{ "code": "ops", "name": "Ops", "count": 2 }],
                            "hotTags": [{ "tag": "ci", "count": 1 }]
                        }))
                    }
                }),
            )
            .route(
                "/api/v1/collections",
                axum::routing::get(move || {
                    let hits = col_hits_route.clone();
                    async move {
                        let n = hits.fetch_add(1, Ordering::SeqCst);
                        if n == 0 {
                            (
                                axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                                axum::Json(serde_json::json!({ "error": "boom" })),
                            )
                        } else {
                            (
                                axum::http::StatusCode::OK,
                                axum::Json(serde_json::json!({
                                    "collections": [{
                                        "id": "starter",
                                        "name": "Starter",
                                        "count": 1,
                                        "skills": [{ "slug": "ops--ranked", "displayName": "Ranked Helper" }]
                                    }]
                                })),
                            )
                        }
                    }
                }),
            )
            .route(
                "/api/v1/skills/ops/ranked",
                axum::routing::get(move || {
                    let hits = detail_hits_route.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        axum::Json(serde_json::json!({
                            "slug": "ops--ranked",
                            "displayName": "Ranked Helper",
                            "guide": { "whenToUse": ["Always"] },
                            "relatedSkills": [{ "slug": "ops--peer", "displayName": "Peer" }]
                        }))
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base_url = format!("http://{addr}");
        let tmp = make_temp_dir("skill-market-v3");
        let cfg_store = ConfigStore::new(tmp.join("app.json"));
        let events = crate::DaemonEventBus::new(16);
        let set_sources = |sources: Value| {
            let cfg_ref = &cfg_store;
            let events_ref = &events;
            async move {
                cfg_ref
                    .set_path("app.skill_market", serde_json::json!({ "sources": sources }), events_ref)
                    .await
                    .unwrap();
            }
        };

        set_sources(serde_json::json!([
            {
                "id": "hub-1",
                "name": "Hub One",
                "provider": "skillhub",
                "url": base_url,
                "enabled": true,
                "api_token": "tok-a"
            },
            {
                "id": "sh-1",
                "name": "Skills SH",
                "provider": "skills-sh",
                "url": base_url,
                "enabled": true,
                "api_token": ""
            }
        ]))
        .await;

        let filter = SkillMarketFilter {
            category: Some("ops".into()),
            sort: Some("stars".into()),
            page: Some(1),
            ..Default::default()
        };
        let ranked = list_skill_market_filtered(&cfg_store, None, Some(10), true, Some("hub-1"), &filter)
            .await
            .unwrap();
        assert_eq!(ranked["total"], 2);
        assert_eq!(ranked["page"], 1);
        assert_eq!(ranked["hasMore"], true);
        assert_eq!(ranked["sources"].as_array().unwrap().len(), 2);
        assert_eq!(ranked["skills"][0]["stars"], 500);

        // Categories cache hits for same source+base+token.
        assert!(get_skill_market_categories(&cfg_store, Some("hub-1")).await.is_ok());
        assert!(get_skill_market_categories(&cfg_store, Some("hub-1")).await.is_ok());
        assert_eq!(cat_hits.load(Ordering::SeqCst), 1);

        // skills-sh does not support SkillHub metadata endpoints.
        assert!(get_skill_market_categories(&cfg_store, Some("sh-1")).await.is_err());
        assert!(get_skill_market_collections(&cfg_store, Some("sh-1")).await.is_err());

        // Collections propagates HTTP 500 instead of silently returning empty list, then caches valid response.
        assert!(get_skill_market_collections(&cfg_store, Some("hub-1")).await.is_err());
        assert!(get_skill_market_collections(&cfg_store, Some("hub-1")).await.is_ok());
        assert!(get_skill_market_collections(&cfg_store, Some("hub-1")).await.is_ok());
        assert_eq!(col_hits.load(Ordering::SeqCst), 2);

        let install_id = format!("skillhub:{base_url}#ops--ranked");
        assert!(get_skill_market_detail(&cfg_store, &install_id).await.is_ok());
        assert!(get_skill_market_detail(&cfg_store, &install_id).await.is_ok());
        assert_eq!(detail_hits.load(Ordering::SeqCst), 1);

        // Rotating token invalidates categories and detail caches.
        set_sources(serde_json::json!([
            {
                "id": "hub-1",
                "name": "Hub One",
                "provider": "skillhub",
                "url": base_url,
                "enabled": true,
                "api_token": "tok-b"
            }
        ]))
        .await;
        assert!(get_skill_market_categories(&cfg_store, Some("hub-1")).await.is_ok());
        assert!(get_skill_market_detail(&cfg_store, &install_id).await.is_ok());
        assert_eq!(cat_hits.load(Ordering::SeqCst), 2);
        assert_eq!(detail_hits.load(Ordering::SeqCst), 2);

        // Changing source id on the same URL and token invalidates categories cache.
        set_sources(serde_json::json!([
            {
                "id": "hub-2",
                "name": "Hub Two",
                "provider": "skillhub",
                "url": base_url,
                "enabled": true,
                "api_token": "tok-b"
            }
        ]))
        .await;
        assert!(get_skill_market_categories(&cfg_store, Some("hub-2")).await.is_ok());
        assert_eq!(cat_hits.load(Ordering::SeqCst), 3);

        // Reject detail for non-SkillHub install id.
        assert!(get_skill_market_detail(&cfg_store, &format!("skills-sh:{base_url}#org/repo@demo"))
            .await
            .is_err());

        server.abort();
        let _ = fs::remove_dir_all(&tmp);
    }
}

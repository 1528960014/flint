//! Real Skill Marketplace discovery and installation bridge for `flint-daemon`.
//!
//! Aligns 1-to-1 with Tauri's `src/apps/desktop/src/api/skill_api.rs` and
//! `openbitfun_services_integrations::skillhub`:
//! - Concurrent multi-source discovery across `skills-sh` and `skillhub`
//!   providers with round-robin interleaving, deduplication, description cache,
//!   and optional diagnostics (`{ skills, sourceErrors }`).
//! - Real SkillHub ZIP download, safety validation, atomic staging, and
//!   `.openbitfun-skillhub.json` origin recording.
//! - Real `npx -y skills add <package> -y -a universal [-g]` installation for
//!   repository-based (`skills-sh`) packages, plus local directory import.
//! - Always initializes the rustls crypto provider before building HTTP clients.

use crate::config::ConfigStore;
use openbitfun_core::service::config::types::{SkillMarketConfig, SkillMarketSource};
use openbitfun_core::service::remote_connect::ensure_rustls_crypto_provider;
use openbitfun_core::service::runtime::RuntimeManager;
use openbitfun_core::util::process_manager;
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;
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

const MAX_PACKAGE_BYTES: usize = 20 * 1024 * 1024;
const MAX_EXTRACTED_BYTES: u64 = 50 * 1024 * 1024;
const MAX_FILES: usize = 1000;
pub const SKILLHUB_ORIGIN_FILE: &str = ".openbitfun-skillhub.json";

static MARKET_DESCRIPTION_CACHE: OnceLock<RwLock<HashMap<String, String>>> = OnceLock::new();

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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillMarketResults {
    pub skills: Vec<SkillMarketItem>,
    pub source_errors: Vec<String>,
}

impl SkillMarketResults {
    pub fn into_response_value(self, include_diagnostics: bool) -> Result<Value, String> {
        if include_diagnostics {
            serde_json::to_value(self)
                .map_err(|e| format!("Failed to serialize skill market results: {e}"))
        } else if self.source_errors.is_empty() {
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
    #[serde(default)]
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

#[derive(Debug, Deserialize)]
struct SkillHubSearchResponse {
    #[serde(default)]
    results: Vec<SkillHubSearchItem>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SkillHubSearchItem {
    slug: String,
    #[serde(alias = "name")]
    display_name: String,
    #[serde(default, alias = "description")]
    summary: Option<String>,
}

// ─── Config Loading ──────────────────────────────────────────────────────────

fn normalize_skill_market_json(mut value: Value) -> Value {
    if let Some(obj) = value.as_object_mut() {
        if let Some(v) = obj.remove("skillhubUrl") {
            obj.entry("skillhub_url".to_string()).or_insert(v);
        }
        if let Some(v) = obj.remove("apiToken") {
            obj.entry("api_token".to_string()).or_insert(v);
        }
        if let Some(sources) = obj.get_mut("sources").and_then(Value::as_array_mut) {
            for src in sources {
                if let Some(src_obj) = src.as_object_mut() {
                    if let Some(v) = src_obj.remove("apiToken") {
                        src_obj.entry("api_token".to_string()).or_insert(v);
                    }
                }
            }
        }
    }
    value
}

pub async fn load_skill_market_config(config_store: &ConfigStore) -> SkillMarketConfig {
    for path in ["app.skill_market", "app.skillMarket"] {
        if let Ok(val) = config_store.get_path(Some(path)).await {
            if !val.is_null() {
                let normalized = normalize_skill_market_json(val);
                if let Ok(parsed) = serde_json::from_value::<SkillMarketConfig>(normalized) {
                    return parsed;
                }
            }
        }
    }
    SkillMarketConfig::default()
}

pub fn normalize_market_limit(value: Option<u32>) -> u32 {
    value
        .unwrap_or(DEFAULT_MARKET_LIMIT)
        .clamp(1, MAX_MARKET_LIMIT)
}

// ─── SkillHub Client & Package Helpers ───────────────────────────────────────

#[derive(Debug)]
pub struct SkillPackage {
    files: BTreeMap<String, PackageFile>,
}

#[derive(Debug)]
struct PackageFile {
    bytes: Vec<u8>,
    #[cfg(unix)]
    unix_mode: Option<u32>,
}

impl SkillPackage {
    pub fn markdown(&self) -> Result<&str, String> {
        let entry = self
            .files
            .get("SKILL.md")
            .ok_or_else(|| "SkillHub package must contain SKILL.md at its root".to_string())?;
        std::str::from_utf8(&entry.bytes).map_err(|_| "SKILL.md must contain UTF-8 text".into())
    }
}

pub struct SkillHubClient {
    base: Url,
    client: Client,
    token: String,
}

impl SkillHubClient {
    pub fn new(base: &str, token: &str) -> Result<Self, String> {
        let mut base = Url::parse(base.trim()).map_err(|_| "Invalid SkillHub URL")?;
        if !matches!(base.scheme(), "https" | "http")
            || base.host_str().is_none()
            || !base.username().is_empty()
            || base.password().is_some()
            || base.query().is_some()
            || base.fragment().is_some()
        {
            return Err(
                "SkillHub URL must be an HTTP(S) deployment root without credentials, query or fragment"
                    .into(),
            );
        }
        base.set_path(&format!("{}/", base.path().trim_end_matches('/')));
        ensure_rustls_crypto_provider();
        let client = Client::builder()
            .timeout(Duration::from_secs(60))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| "Failed to initialize SkillHub client")?;
        Ok(Self {
            base,
            client,
            token: token.trim().into(),
        })
    }

    pub fn installation_id(&self, slug: &str) -> Result<String, String> {
        validate_slug(slug)?;
        Ok(format!(
            "skillhub:{}#{}",
            self.base.as_str().trim_end_matches('/'),
            slug
        ))
    }

    pub fn slug_from_installation_id<'a>(&self, id: &'a str) -> Result<&'a str, String> {
        let prefix = format!("skillhub:{}#", self.base.as_str().trim_end_matches('/'));
        let slug = id.strip_prefix(&prefix).ok_or(
            "Skill belongs to a different marketplace. Refresh marketplace results and retry.",
        )?;
        validate_slug(slug)?;
        Ok(slug)
    }

    pub fn detail_url(&self, slug: &str) -> Result<String, String> {
        validate_slug(slug)?;
        let (namespace, name) = slug.split_once("--").unwrap_or(("global", slug));
        let mut url = self
            .base
            .join("space/")
            .map_err(|_| "Invalid SkillHub URL")?;
        url.path_segments_mut()
            .map_err(|_| "Invalid SkillHub URL")?
            .pop_if_empty()
            .push(namespace)
            .push(name);
        Ok(url.into())
    }

    async fn get(&self, path: &str, query: &[(&str, String)]) -> Result<reqwest::Response, String> {
        let url = self.base.join(path).map_err(|_| "Invalid SkillHub URL")?;
        let mut request = self.client.get(url).query(query);
        if !self.token.is_empty() {
            request = request.bearer_auth(&self.token);
        }
        let response = request
            .send()
            .await
            .map_err(|_| "Could not reach SkillHub. Check the URL and network connection.")?;
        match response.status().as_u16() {
            401 => Err("SkillHub authentication failed. Check the API token.".into()),
            403 => Err("You do not have permission to access this SkillHub resource.".into()),
            code if !(200..300).contains(&code) => {
                Err(format!("SkillHub request failed with status {code}"))
            }
            _ => Ok(response),
        }
    }

    async fn search(&self, query: &str, limit: u32) -> Result<Vec<SkillHubSearchItem>, String> {
        let response = self
            .get(
                "api/v1/search",
                &[
                    ("q", query.into()),
                    ("limit", limit.to_string()),
                    ("page", "0".into()),
                ],
            )
            .await?;
        let payload: SkillHubSearchResponse = response
            .json()
            .await
            .map_err(|_| "Invalid SkillHub search response")?;
        for item in &payload.results {
            validate_slug(&item.slug)?;
        }
        Ok(payload.results)
    }

    pub async fn download(&self, slug: &str) -> Result<Vec<u8>, String> {
        validate_slug(slug)?;
        let (namespace, name) = slug.split_once("--").unwrap_or(("global", slug));
        let mut url = self
            .base
            .join("api/v1/skills/")
            .map_err(|_| "Invalid SkillHub URL")?;
        url.path_segments_mut()
            .map_err(|_| "Invalid SkillHub URL")?
            .pop_if_empty()
            .push(namespace)
            .push(name)
            .push("download");
        let mut response = self.get(url.as_str(), &[]).await?;
        if response
            .content_length()
            .is_some_and(|size| size > MAX_PACKAGE_BYTES as u64)
        {
            return Err("SkillHub package exceeds 20 MiB".into());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| "Failed to download SkillHub package")?
        {
            if bytes.len().saturating_add(chunk.len()) > MAX_PACKAGE_BYTES {
                return Err("SkillHub package exceeds 20 MiB".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }
}

fn portable_path_component(name: &str) -> bool {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.ends_with(['.', ' '])
        || name.contains(['\\', ':', '<', '>', '"', '|', '?', '*'])
        || name.chars().any(char::is_control)
    {
        return false;
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        && !(stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && matches!(stem.as_bytes()[3], b'1'..=b'9'))
}

pub fn validate_slug(slug: &str) -> Result<(), String> {
    if !portable_path_component(slug)
        || slug == "."
        || slug == ".."
        || slug.contains(['/', '\\', ':', '#', '?', '@'])
        || slug.chars().any(char::is_control)
    {
        return Err("Invalid SkillHub skill coordinate".into());
    }
    Ok(())
}

/// Validates a SkillHub ZIP archive in memory before writing anything to disk.
pub fn unpack_skillhub_package(bytes: &[u8]) -> Result<SkillPackage, String> {
    if bytes.len() > MAX_PACKAGE_BYTES {
        return Err("SkillHub package exceeds 20 MiB".into());
    }
    let mut archive =
        zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| "Invalid SkillHub ZIP package")?;
    if archive.len() > MAX_FILES {
        return Err("SkillHub package contains too many files".into());
    }
    let mut files = BTreeMap::new();
    let mut total = 0u64;
    let mut seen_paths = HashSet::new();
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|_| "Invalid SkillHub ZIP entry")?;
        let name = entry.name().to_string();
        if entry.enclosed_name().is_none()
            || name.starts_with('/')
            || name.contains(['\\', ':'])
            || name
                .trim_end_matches('/')
                .split('/')
                .any(|part| !portable_path_component(part))
            || entry
                .unix_mode()
                .is_some_and(|mode| mode & 0o170000 == 0o120000)
        {
            return Err("Unsafe path in SkillHub package".into());
        }
        if entry.is_dir() {
            continue;
        }
        if name.eq_ignore_ascii_case(SKILLHUB_ORIGIN_FILE) {
            return Err("SkillHub package contains reserved installation metadata".into());
        }
        total = total
            .checked_add(entry.size())
            .ok_or("SkillHub package size overflow")?;
        if total > MAX_EXTRACTED_BYTES {
            return Err("SkillHub extracted package exceeds 50 MiB".into());
        }
        let mut content = Vec::new();
        entry
            .by_ref()
            .take(MAX_EXTRACTED_BYTES + 1)
            .read_to_end(&mut content)
            .map_err(|_| "Failed to read SkillHub ZIP entry")?;
        if content.len() as u64 > entry.size() {
            return Err("Invalid SkillHub ZIP entry size".into());
        }
        if !seen_paths.insert(name.to_lowercase()) {
            return Err("Duplicate path in SkillHub package".into());
        }
        files.insert(
            name,
            PackageFile {
                bytes: content,
                #[cfg(unix)]
                unix_mode: entry.unix_mode(),
            },
        );
    }
    if files
        .get("SKILL.md")
        .is_some_and(|file| file.bytes.len() > 1024 * 1024)
    {
        return Err("SKILL.md exceeds the 1 MiB discovery limit".into());
    }
    if !files.contains_key("SKILL.md") {
        return Err("SkillHub package must contain SKILL.md at its root".into());
    }
    Ok(SkillPackage { files })
}

/// Stages a validated SkillHub package outside `root` and atomically renames it
/// into place without replacing an existing skill directory.
pub fn install_skillhub_package(
    root: &Path,
    slug: &str,
    files: &SkillPackage,
    origin: &str,
) -> Result<(), String> {
    validate_slug(slug)?;
    fs::create_dir_all(root).map_err(|e| format!("Failed to create Skills directory: {e}"))?;
    let target = root.join(slug);
    if target.symlink_metadata().is_ok() {
        return Err("Skill already exists in the selected directory".into());
    }
    let stage_parent = root
        .parent()
        .ok_or_else(|| "Skills directory must have a parent".to_string())?;
    let stage_dir = stage_parent.join(format!(".skillhub-{}", Uuid::new_v4().simple()));
    fs::create_dir_all(&stage_dir).map_err(|e| format!("Failed to stage Skill: {e}"))?;

    let write_res = (|| -> Result<(), String> {
        for (name, file) in &files.files {
            let path = stage_dir.join(name);
            fs::create_dir_all(path.parent().ok_or("Invalid Skill path")?)
                .map_err(|e| format!("Failed to stage Skill: {e}"))?;
            fs::write(&path, &file.bytes).map_err(|e| format!("Failed to stage Skill: {e}"))?;
        }
        #[cfg(unix)]
        for (name, file) in &files.files {
            use std::os::unix::fs::PermissionsExt;
            if let Some(mode) = file.unix_mode {
                fs::set_permissions(
                    stage_dir.join(name),
                    fs::Permissions::from_mode((mode & 0o777) | 0o400),
                )
                .map_err(|e| format!("Failed to set Skill file permissions: {e}"))?;
            }
        }
        let marker = serde_json::json!({ "version": 1, "installationSource": origin });
        fs::write(stage_dir.join(SKILLHUB_ORIGIN_FILE), marker.to_string())
            .map_err(|e| format!("Failed to write Skill origin: {e}"))?;
        fs::rename(&stage_dir, &target).map_err(|e| format!("Failed to install Skill: {e}"))?;
        Ok(())
    })();

    if write_res.is_err() {
        let _ = fs::remove_dir_all(&stage_dir);
    }
    write_res
}

/// Reads `.openbitfun-skillhub.json` from a local skill directory if present.
pub fn read_skillhub_installation_source(skill_dir: &Path) -> Option<String> {
    let file = fs::File::open(skill_dir.join(SKILLHUB_ORIGIN_FILE)).ok()?;
    let mut bytes = Vec::new();
    file.take(8193).read_to_end(&mut bytes).ok()?;
    if bytes.len() > 8192 {
        return None;
    }
    let marker: Value = serde_json::from_slice(&bytes).ok()?;
    if marker.get("version")?.as_u64()? != 1 {
        return None;
    }
    let source = marker.get("installationSource")?.as_str()?;
    source.starts_with("skillhub:").then(|| source.to_string())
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
    let mut tasks = JoinSet::new();
    for (index, source) in market
        .sources
        .iter()
        .filter(|s| s.enabled)
        .cloned()
        .enumerate()
    {
        let query = query.map(str::to_owned);
        tasks.spawn(async move {
            let result = fetch_market_source(&source, query.as_deref(), limit).await;
            (index, source.name, result)
        });
    }
    let mut responses = Vec::new();
    let mut source_errors = Vec::new();
    while let Some(result) = tasks.join_next().await {
        match result {
            Ok((index, _, Ok(items))) => {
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
    }
}

async fn fetch_market_source(
    source: &SkillMarketSource,
    query: Option<&str>,
    limit: u32,
) -> Result<Vec<SkillMarketItem>, String> {
    let base = source_base_url(source)?;
    let mut items = match source.provider.as_str() {
        "skills-sh" => {
            fetch_skills_sh_market(
                &base,
                &source.api_token,
                query.unwrap_or(DEFAULT_MARKET_QUERY),
                limit,
            )
            .await?
        }
        "skillhub" => {
            let client = SkillHubClient::new(&base, &source.api_token)?;
            client
                .search(query.unwrap_or(""), limit)
                .await?
                .into_iter()
                .map(|item| {
                    Ok(SkillMarketItem {
                        url: client.detail_url(&item.slug)?,
                        install_id: client.installation_id(&item.slug)?,
                        id: item.slug,
                        name: item.display_name,
                        description: item.summary.unwrap_or_default(),
                        source: base.clone(),
                        installs: 0,
                        market_name: None,
                    })
                })
                .collect::<Result<Vec<_>, String>>()?
        }
        _ => return Err("Unsupported marketplace API format".into()),
    };
    for item in &mut items {
        item.market_name = Some(source.name.clone());
        if source.provider == "skills-sh" {
            item.install_id = format!("skills-sh:{base}#{}", item.install_id);
        }
        item.id = format!("{}:{}#{}", source.provider, base, item.id);
    }
    Ok(items)
}

async fn fetch_skills_sh_market(
    api_base: &str,
    api_token: &str,
    query: &str,
    limit: u32,
) -> Result<Vec<SkillMarketItem>, String> {
    let base_url = api_base.trim_end_matches('/');
    let endpoint = format!("{base_url}/api/search");

    ensure_rustls_crypto_provider();
    let client = Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| "Failed to initialize marketplace client")?;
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

    let payload: SkillSearchApiResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to decode skill market response: {e}"))?;

    let mut seen_install_ids: HashSet<String> = HashSet::new();
    let mut items = Vec::new();

    for raw in payload.skills {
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

        if !seen_install_ids.insert(install_id.clone()) {
            continue;
        }

        items.push(SkillMarketItem {
            id: raw.id.clone(),
            name: raw.name,
            description: raw.description,
            source,
            installs: raw.installs,
            url: format!("{base_url}/{}", raw.id.trim_start_matches('/')),
            install_id,
            market_name: None,
        });
    }

    fill_market_descriptions(&client, base_url, &mut items).await;

    Ok(items)
}

fn market_description_cache() -> &'static RwLock<HashMap<String, String>> {
    MARKET_DESCRIPTION_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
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
        let client_clone = client.clone();
        let page_url = format!("{base_url}/{}", skill_id.trim_start_matches('/'));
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
    let response = timeout(
        Duration::from_secs(MARKET_DESC_FETCH_TIMEOUT_SECS),
        client.get(page_url).send(),
    )
    .await
    .ok()?
    .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let html = timeout(
        Duration::from_secs(MARKET_DESC_FETCH_TIMEOUT_SECS),
        response.text(),
    )
    .await
    .ok()?
    .ok()?;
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
) -> Result<Value, String> {
    let market = load_skill_market_config(config_store).await;
    let trimmed = query.map(str::trim).filter(|s| !s.is_empty());
    fetch_configured_skill_markets(&market, trimmed, normalize_market_limit(limit))
        .await
        .into_response_value(include_diagnostics)
}

pub async fn search_skill_market(
    config_store: &ConfigStore,
    query: &str,
    limit: Option<u32>,
    include_diagnostics: bool,
) -> Result<Value, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return SkillMarketResults {
            skills: vec![],
            source_errors: vec![],
        }
        .into_response_value(include_diagnostics);
    }
    let market = load_skill_market_config(config_store).await;
    fetch_configured_skill_markets(&market, Some(trimmed), normalize_market_limit(limit))
        .await
        .into_response_value(include_diagnostics)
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

fn collect_installed_skill_names_sync(
    base_dir: &Path,
    workspace_root: Option<&Path>,
) -> HashSet<String> {
    let mut dirs = vec![base_dir.join("skills")];
    if let Some(home) = std::env::var_os("FLINT_HOME_DIR")
        .or_else(|| std::env::var_os("HOME"))
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
    {
        dirs.push(home.join(".agents").join("skills"));
    }
    if let Some(ws) = workspace_root {
        dirs.push(ws.join(".flint").join("skills"));
        dirs.push(ws.join(".openbitfun").join("skills"));
        dirs.push(ws.join(".agents").join("skills"));
    }

    let mut names = HashSet::new();
    for root in dirs {
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let skill_md = path.join("SKILL.md");
            if let Ok(content) = fs::read_to_string(&skill_md) {
                let fallback = entry.file_name().to_string_lossy().to_string();
                let name = extract_skill_name_from_markdown(&content, &fallback);
                names.insert(name);
            }
        }
    }
    names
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

fn copy_local_tree(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir(dst).map_err(|e| format!("Failed to stage {}: {e}", dst.display()))?;
    for entry in fs::read_dir(src).map_err(|e| format!("Failed to read {}: {e}", src.display()))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let to = dst.join(entry.file_name());
        if local_metadata(&path)?.is_dir() {
            copy_local_tree(&path, &to)?;
        } else {
            fs::copy(&path, to).map_err(|e| format!("Failed to copy {}: {e}", path.display()))?;
        }
    }
    Ok(())
}

fn install_local_skill(source: &Path, root: &Path) -> Result<(Vec<String>, String), String> {
    if !local_metadata(source)?.is_dir() {
        return Err("Local Skill source must be a directory".into());
    }
    let src = fs::canonicalize(source).map_err(|e| format!("Cannot resolve local Skill: {e}"))?;
    if !local_metadata(&src.join("SKILL.md"))?.is_file() {
        return Err("Local Skill must contain a regular SKILL.md at its root".into());
    }
    let slug =
        sanitize_local_skill_slug(src.file_name().and_then(|s| s.to_str()).unwrap_or("skill"));
    validate_slug(&slug)?;
    let root = canonical_install_root(root)?;
    let target = root.join(&slug);
    let existing = match fs::symlink_metadata(&target) {
        Ok(meta) if meta.is_dir() && !is_local_link(&meta) => Some(
            fs::canonicalize(&target).map_err(|e| format!("Cannot resolve Skill target: {e}"))?,
        ),
        Ok(_) => return Err(format!("Unsafe Skill install target: {}", target.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("Cannot inspect Skill target: {e}")),
    };
    let resolved = existing.as_deref().unwrap_or(&target);
    if resolved.starts_with(&src) || src.starts_with(resolved) {
        return Err("Local Skill source and install target overlap".into());
    }
    fs::create_dir_all(&root).map_err(|e| format!("Cannot create skills directory: {e}"))?;
    // Same volume as target, outside the source, and no discoverable SKILL.md at
    // the stage root. The public directory is never the copy destination.
    let stage = root.join(format!(".local-skill-{}", Uuid::new_v4().simple()));
    fs::create_dir(&stage).map_err(|e| format!("Cannot create Skill stage: {e}"))?;
    let staged = stage.join("new");
    let result = (|| {
        copy_local_tree(&src, &staged)?;
        let md = fs::read_to_string(staged.join("SKILL.md"))
            .map_err(|e| format!("Cannot read staged SKILL.md: {e}"))?;
        if md.trim().is_empty() {
            return Err("Local SKILL.md must not be empty".into());
        }
        let name = extract_skill_name_from_markdown(&md, &slug);
        if existing.is_some() {
            replace_local_skill(&staged, &target)
        } else {
            fs::rename(&staged, &target)
        }
        .map_err(|e| format!("Cannot atomically install {}: {e}", target.display()))?;
        Ok((
            vec![name],
            format!("Installed skill '{slug}' into {}", target.display()),
        ))
    })();
    if let Err(e) = fs::remove_dir_all(&stage) {
        log::warn!("Cannot remove local Skill stage {}: {e}", stage.display());
    }
    result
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

/// Downloads and installs a skill package from:
/// 1. A local directory path (preserved for local import workflows),
/// 2. A configured `skillhub` source (ZIP download + validation + atomic install), or
/// 3. A configured `skills-sh` repository coordinate via `npx -y skills add`.
pub async fn download_skill_market(
    config_store: &ConfigStore,
    base_dir: &Path,
    raw_package: &str,
    raw_level: Option<&str>,
    workspace_root: Option<PathBuf>,
    is_remote_workspace: bool,
) -> Result<SkillMarketDownloadResult, String> {
    let package = raw_package.trim().to_string();
    if package.is_empty() {
        return Err("Skill package cannot be empty".to_string());
    }

    let level = match raw_level.map(str::trim) {
        Some(l) if l.eq_ignore_ascii_case("user") => "user".to_string(),
        _ => "project".to_string(),
    };

    if level == "project" && is_remote_workspace {
        return Err(
            "Downloading project skills into remote workspaces is not supported yet".to_string(),
        );
    }

    // 1. Preserve local directory import when `package` points to an existing local directory.
    let local_src = PathBuf::from(&package);
    if local_src.is_dir() {
        let target_root = if level == "user" {
            base_dir.join("skills")
        } else {
            workspace_root
                .as_ref()
                .map(|ws| ws.join(".flint").join("skills"))
                .unwrap_or_else(|| base_dir.join("skills"))
        };
        let (installed_skills, output) =
            tokio::task::spawn_blocking(move || install_local_skill(&local_src, &target_root))
                .await
                .map_err(|e| format!("Local skill import task failed: {e}"))??;
        return Ok(SkillMarketDownloadResult {
            package,
            level,
            installed_skills,
            output,
        });
    }

    let project_workspace_root = if level == "project" {
        Some(
            workspace_root.ok_or_else(|| {
                "No workspace open, cannot add project-level Skill".to_string()
            })?,
        )
    } else {
        None
    };

    let market = load_skill_market_config(config_store).await;
    let selected = resolve_market_installation(&market, &package)?;

    // 2. SkillHub ZIP download & installation.
    if selected.provider == "skillhub" {
        let client = SkillHubClient::new(&selected.url, &selected.api_token)?;
        let slug = client.slug_from_installation_id(&package)?.to_string();
        let bytes = client.download(&slug).await?;
        let files = tokio::task::spawn_blocking(move || unpack_skillhub_package(&bytes))
            .await
            .map_err(|e| format!("SkillHub package validation failed: {e}"))??;
        let markdown = files.markdown()?.to_string();
        let name = extract_skill_name_from_markdown(&markdown, &slug);

        let root = if let Some(ws_path) = &project_workspace_root {
            ws_path.join(".flint").join("skills")
        } else {
            base_dir.join("skills")
        };
        let origin = package.clone();
        let slug_clone = slug.clone();
        tokio::task::spawn_blocking(move || {
            install_skillhub_package(&root, &slug_clone, &files, &origin)
        })
        .await
        .map_err(|e| format!("SkillHub installation failed: {e}"))??;

        return Ok(SkillMarketDownloadResult {
            package,
            level,
            installed_skills: vec![name],
            output: "Skill downloaded successfully.".to_string(),
        });
    }

    // 3. Repository-based skills installer (`npx -y skills add ... -y -a universal [-g]`).
    let stripped_package = package
        .strip_prefix(&format!("skills-sh:{}#", source_base_url(&selected)?))
        .unwrap_or(&package)
        .to_string();

    let base_before = base_dir.to_path_buf();
    let ws_before = project_workspace_root.clone();
    let before_names = tokio::task::spawn_blocking(move || {
        collect_installed_skill_names_sync(&base_before, ws_before.as_deref())
    })
    .await
    .map_err(|e| format!("Failed to scan installed skills: {e}"))?;

    let (npx_program, merged_path) = match RuntimeManager::new() {
        Ok(rm) => {
            let current_path = std::env::var("PATH").ok();
            let merged = rm.merged_path_env(current_path.as_deref());
            let resolved = rm
                .resolve_command("npx")
                .map(|r| r.command)
                .or_else(|| which::which("npx").ok().map(|p| p.to_string_lossy().to_string()))
                .ok_or_else(|| {
                    "Command 'npx' is not available. Install Node.js or configure OpenBitFun runtimes."
                        .to_string()
                })?;
            (resolved, merged)
        }
        Err(_) => {
            let resolved = which::which("npx")
                .map(|p| p.to_string_lossy().to_string())
                .map_err(|_| {
                    "Command 'npx' is not available. Install Node.js or configure OpenBitFun runtimes."
                        .to_string()
                })?;
            (resolved, None)
        }
    };

    let mut command = process_manager::create_tokio_command(&npx_program);
    command
        .arg("-y")
        .arg("skills")
        .arg("add")
        .arg(&stripped_package)
        .arg("-y")
        .arg("-a")
        .arg("universal");

    if level == "user" {
        command.arg("-g");
    }
    if let Some(ws_path) = project_workspace_root.as_ref() {
        command.current_dir(ws_path);
    }
    if let Some(path_env) = merged_path.as_deref() {
        command.env("PATH", path_env);
        #[cfg(windows)]
        {
            command.env("Path", path_env);
        }
    }
    command.stdout(Stdio::piped());
    command.stderr(Stdio::piped());

    let output = command
        .output()
        .await
        .map_err(|e| format!("Failed to execute skills installer: {e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();

    if !output.status.success() {
        let exit_code = output.status.code().unwrap_or(-1);
        let detail = if !stderr.trim().is_empty() {
            truncate_preview(stderr.trim())
        } else if !stdout.trim().is_empty() {
            truncate_preview(stdout.trim())
        } else {
            "Unknown installer error".to_string()
        };
        return Err(format!(
            "Failed to download skill package '{}' (exit code {}): {}",
            stripped_package, exit_code, detail
        ));
    }

    let base_after = base_dir.to_path_buf();
    let ws_after = project_workspace_root.clone();
    let after_names = tokio::task::spawn_blocking(move || {
        collect_installed_skill_names_sync(&base_after, ws_after.as_deref())
    })
    .await
    .map_err(|e| format!("Failed to scan installed skills after download: {e}"))?;

    let mut installed_skills: Vec<String> = after_names
        .into_iter()
        .filter(|name| !before_names.contains(name))
        .collect();
    installed_skills.sort();
    installed_skills.dedup();

    Ok(SkillMarketDownloadResult {
        package: stripped_package,
        level,
        installed_skills,
        output: summarize_command_output(&stdout, &stderr),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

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
        dir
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
        fs::write(src.join("SKILL.md"), "# first").unwrap();
        fs::write(src.join("obsolete"), "old").unwrap();
        install_local_skill(&src, &root).unwrap();
        let target = root.join("demo");
        fs::remove_file(src.join("obsolete")).unwrap();
        fs::create_dir(src.join("nested")).unwrap();
        fs::write(src.join("nested/asset"), "new").unwrap();
        fs::write(src.join("SKILL.md"), "---\nname: updated\n---\n# updated").unwrap();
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
    async fn skill_market_discovery_and_skillhub_download_work_against_mock_servers() {
        let zip_bytes = make_zip(&[(
            "SKILL.md",
            b"---\nname: \"deploy-helper\"\ndescription: \"Helps deploy\"\n---\n\n# Deploy\n",
        )]);

        let app = axum::Router::new()
            .route(
                "/api/search",
                axum::routing::get(|| async {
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

        // 1. Discovery interleaves both markets
        let diag = list_skill_market(&cfg_store, Some("deploy"), Some(10), true)
            .await
            .expect("list_skill_market should succeed");
        assert_eq!(diag["sourceErrors"].as_array().unwrap().len(), 0);
        let skills = diag["skills"].as_array().unwrap();
        assert_eq!(skills.len(), 2);
        assert_eq!(skills[0]["marketName"], "Mock Skills.sh");
        assert_eq!(skills[1]["marketName"], "Mock SkillHub");
        let hub_install_id = skills[1]["installId"].as_str().unwrap().to_string();
        assert_eq!(
            hub_install_id,
            format!("skillhub:{base_url}#ops--deploy-helper")
        );

        // 2. Empty search query short-circuits cleanly
        let empty = search_skill_market(&cfg_store, "   ", Some(10), false)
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

        server.abort();
        let _ = fs::remove_dir_all(&tmp);
    }
}

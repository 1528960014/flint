//! SkillHub's ClawHub-compatible discovery and ZIP download protocol.
//! No npm subprocess or controller-side filesystem is involved.

use reqwest::Url;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{Cursor, Read};
use std::path::Path;
use std::time::Duration;

const MAX_SEARCH_BYTES: usize = 2 * 1024 * 1024;
const MAX_PACKAGE_BYTES: usize = 20 * 1024 * 1024;
const MAX_EXTRACTED_BYTES: u64 = 50 * 1024 * 1024;
const MAX_FILES: usize = 1000;
pub const ORIGIN_FILE: &str = ".openbitfun-skillhub.json";

pub struct SkillHubClient {
    base: Url,
    client: reqwest::Client,
    token: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillHubFilter {
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default, alias = "sub_category")]
    pub sub_category: Option<String>,
    #[serde(default)]
    pub sort: Option<String>,
    #[serde(default)]
    pub tag: Option<String>,
    #[serde(default)]
    pub featured: Option<bool>,
    #[serde(default)]
    pub page: Option<u32>,
}

#[derive(Debug, Clone, Default)]
pub struct SkillHubPageMeta {
    pub total: Option<u64>,
    pub page: Option<u32>,
    pub has_more: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub results: Vec<SearchItem>,
    #[serde(default)]
    pub total: Option<u64>,
    #[serde(default)]
    pub page: Option<u32>,
    #[serde(default, alias = "has_more")]
    pub has_more: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchItem {
    pub slug: String,
    #[serde(alias = "name")]
    pub display_name: String,
    #[serde(default, alias = "description")]
    pub summary: Option<String>,
    #[serde(default, alias = "one_liner")]
    pub one_liner: Option<String>,
    #[serde(default, alias = "summary_zh")]
    pub summary_zh: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub repo: Option<String>,
    #[serde(default)]
    pub stars: Option<u64>,
    #[serde(default)]
    pub featured: Option<bool>,
    #[serde(default, alias = "global_rank")]
    pub global_rank: Option<u32>,
    #[serde(default, alias = "category_rank")]
    pub category_rank: Option<u32>,
    #[serde(default, alias = "featured_rank")]
    pub featured_rank: Option<u32>,
    #[serde(default, alias = "rank_tier")]
    pub rank_tier: Option<String>,
    #[serde(default, alias = "primary_category")]
    pub primary_category: Option<String>,
    #[serde(default, alias = "primary_category_name")]
    pub primary_category_name: Option<String>,
    #[serde(default, alias = "sub_category")]
    pub sub_category: Option<String>,
    #[serde(default, alias = "sub_category_name")]
    pub sub_category_name: Option<String>,
    #[serde(default, alias = "use_case_tags")]
    pub use_case_tags: Option<Vec<String>>,
    #[serde(default, alias = "install_cmd")]
    pub install_cmd: Option<String>,
    #[serde(default, alias = "board_rank")]
    pub board_rank: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoriesStats {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub featured: Option<u64>,
    #[serde(default, alias = "primary_categories", skip_serializing_if = "Option::is_none")]
    pub primary_categories: Option<u32>,
    #[serde(default, alias = "sub_categories", skip_serializing_if = "Option::is_none")]
    pub sub_categories: Option<u32>,
    #[serde(default, alias = "static_pages", skip_serializing_if = "Option::is_none")]
    pub static_pages: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubCategoryEntry {
    pub code: String,
    pub name: String,
    #[serde(default)]
    pub count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryTopSkill {
    pub slug: String,
    #[serde(alias = "display_name", alias = "name")]
    pub display_name: String,
    #[serde(default, alias = "one_liner", skip_serializing_if = "Option::is_none")]
    pub one_liner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stars: Option<u64>,
    #[serde(default, alias = "global_rank", skip_serializing_if = "Option::is_none")]
    pub global_rank: Option<u32>,
    #[serde(default, alias = "category_rank", skip_serializing_if = "Option::is_none")]
    pub category_rank: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub featured: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryEntry {
    pub code: String,
    pub name: String,
    #[serde(default, alias = "en_name", skip_serializing_if = "Option::is_none")]
    pub en_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desc: Option<String>,
    #[serde(default)]
    pub count: u64,
    #[serde(default, alias = "featured_count", skip_serializing_if = "Option::is_none")]
    pub featured_count: Option<u64>,
    #[serde(default, alias = "static_count", skip_serializing_if = "Option::is_none")]
    pub static_count: Option<u64>,
    #[serde(default, alias = "top_skills", skip_serializing_if = "Option::is_none")]
    pub top_skills: Option<Vec<CategoryTopSkill>>,
    #[serde(default, alias = "sub_categories", skip_serializing_if = "Option::is_none")]
    pub sub_categories: Option<Vec<SubCategoryEntry>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotTagEntry {
    pub tag: String,
    #[serde(default)]
    pub count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoriesResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stats: Option<CategoriesStats>,
    pub categories: Vec<CategoryEntry>,
    #[serde(default, alias = "hot_tags")]
    pub hot_tags: Vec<HotTagEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionSkillEntry {
    pub slug: String,
    #[serde(alias = "display_name", alias = "name")]
    pub display_name: String,
    #[serde(default, alias = "one_liner", skip_serializing_if = "Option::is_none")]
    pub one_liner: Option<String>,
    #[serde(default, alias = "summary_zh", skip_serializing_if = "Option::is_none")]
    pub summary_zh: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stars: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub featured: Option<bool>,
    #[serde(default, alias = "global_rank", skip_serializing_if = "Option::is_none")]
    pub global_rank: Option<u32>,
    #[serde(default, alias = "category_rank", skip_serializing_if = "Option::is_none")]
    pub category_rank: Option<u32>,
    #[serde(default, alias = "primary_category", skip_serializing_if = "Option::is_none")]
    pub primary_category: Option<String>,
    #[serde(default, alias = "primary_category_name", skip_serializing_if = "Option::is_none")]
    pub primary_category_name: Option<String>,
    #[serde(default, alias = "use_case_tags", skip_serializing_if = "Option::is_none")]
    pub use_case_tags: Option<Vec<String>>,
    #[serde(default, alias = "detail_url", skip_serializing_if = "Option::is_none")]
    pub detail_url: Option<String>,
    #[serde(default, alias = "install_cmd", skip_serializing_if = "Option::is_none")]
    pub install_cmd: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionEntry {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub badge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desc: Option<String>,
    #[serde(default)]
    pub count: u64,
    #[serde(default)]
    pub skills: Vec<CollectionSkillEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionsResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub collections: Vec<CollectionEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillGuide {
    #[serde(default, alias = "one_liner", skip_serializing_if = "Option::is_none")]
    pub one_liner: Option<String>,
    #[serde(default, alias = "when_to_use", skip_serializing_if = "Option::is_none")]
    pub when_to_use: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highlights: Option<Vec<String>>,
    #[serde(default, alias = "quick_start", skip_serializing_if = "Option::is_none")]
    pub quick_start: Option<Vec<String>>,
    #[serde(default, alias = "sample_prompt", skip_serializing_if = "Option::is_none")]
    pub sample_prompt: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelatedSkillEntry {
    pub slug: String,
    #[serde(alias = "display_name", alias = "name")]
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stars: Option<u64>,
    #[serde(default, alias = "category_rank", skip_serializing_if = "Option::is_none")]
    pub category_rank: Option<u32>,
    #[serde(default, alias = "primary_category_name", skip_serializing_if = "Option::is_none")]
    pub primary_category_name: Option<String>,
    #[serde(default, alias = "one_liner", skip_serializing_if = "Option::is_none")]
    pub one_liner: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillDetailResponse {
    pub slug: String,
    #[serde(alias = "display_name", alias = "name")]
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, alias = "skill_path", skip_serializing_if = "Option::is_none")]
    pub skill_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stars: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub featured: Option<bool>,
    #[serde(default, alias = "global_rank", skip_serializing_if = "Option::is_none")]
    pub global_rank: Option<u32>,
    #[serde(default, alias = "category_rank", skip_serializing_if = "Option::is_none")]
    pub category_rank: Option<u32>,
    #[serde(default, alias = "featured_rank", skip_serializing_if = "Option::is_none")]
    pub featured_rank: Option<u32>,
    #[serde(default, alias = "primary_category", skip_serializing_if = "Option::is_none")]
    pub primary_category: Option<String>,
    #[serde(default, alias = "primary_category_name", skip_serializing_if = "Option::is_none")]
    pub primary_category_name: Option<String>,
    #[serde(default, alias = "sub_category_name", skip_serializing_if = "Option::is_none")]
    pub sub_category_name: Option<String>,
    #[serde(default, alias = "use_case_tags", skip_serializing_if = "Option::is_none")]
    pub use_case_tags: Option<Vec<String>>,
    #[serde(default, alias = "one_liner", skip_serializing_if = "Option::is_none")]
    pub one_liner: Option<String>,
    #[serde(default, alias = "summary_zh", skip_serializing_if = "Option::is_none")]
    pub summary_zh: Option<String>,
    #[serde(default, alias = "summary_en", skip_serializing_if = "Option::is_none")]
    pub summary_en: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guide: Option<SkillGuide>,
    #[serde(default, alias = "install_cmd", skip_serializing_if = "Option::is_none")]
    pub install_cmd: Option<String>,
    #[serde(default, alias = "detail_url", skip_serializing_if = "Option::is_none")]
    pub detail_url: Option<String>,
    #[serde(default, alias = "github_url", skip_serializing_if = "Option::is_none")]
    pub github_url: Option<String>,
    #[serde(default, alias = "related_skills", skip_serializing_if = "Option::is_none")]
    pub related_skills: Option<Vec<RelatedSkillEntry>>,
}

/// A validated archive. Its paths cannot be supplied independently to the installer.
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
    /// Populate a fresh private directory. Each host retains its own atomic
    /// publication and receipt rules, never accepting those from the archive.
    pub fn write_to_stage(&self, stage: &Path, origin: &str) -> Result<(), String> {
        use std::io::Write;
        for (name, file) in &self.files {
            let path = stage.join(name);
            std::fs::create_dir_all(path.parent().ok_or("Invalid Skill path")?)
                .map_err(|e| format!("Failed to stage Skill: {e}"))?;
            std::fs::File::create_new(&path)
                .and_then(|mut out| out.write_all(&file.bytes))
                .map_err(|e| format!("Failed to stage Skill: {e}"))?;
        }
        #[cfg(unix)]
        for (name, file) in &self.files {
            use std::os::unix::fs::PermissionsExt;
            if let Some(mode) = file.unix_mode {
                std::fs::set_permissions(
                    stage.join(name),
                    std::fs::Permissions::from_mode((mode & 0o755) | 0o400),
                )
                .map_err(|e| format!("Failed to set Skill file permissions: {e}"))?;
            }
        }
        let marker = serde_json::json!({ "version": 1, "installationSource": origin });
        std::fs::File::create_new(stage.join(ORIGIN_FILE))
            .and_then(|mut out| out.write_all(marker.to_string().as_bytes()))
            .map_err(|e| format!("Failed to write Skill origin: {e}"))?;
        Ok(())
    }

    pub fn markdown(&self) -> Result<&str, String> {
        std::str::from_utf8(&self.files["SKILL.md"].bytes)
            .map_err(|_| "SKILL.md must contain UTF-8 text".into())
    }
}

// A reverse proxy might decode escaped separators or a second escape before
// routing. Do not forward credentials through such a path, even on one origin.
fn safe_deployment_path(url: &Url) -> bool {
    let path = url.path().to_ascii_lowercase();
    !["%2f", "%5c", "%25", "%00"].iter().any(|escape| path.contains(escape))
}

/// Both marketplace protocols use an explicitly configured deployment root.
/// A provider can redirect to a local artifact path, not choose a new host,
/// port or scheme on the user's network. Never send the search URL as Referer.
pub fn market_client(base: &Url, token: &str, timeout: Duration) -> Result<reqwest::Client, String> {
    if !matches!(base.scheme(), "http" | "https") || !base.username().is_empty()
        || base.password().is_some() || base.query().is_some() || base.fragment().is_some()
        || !safe_deployment_path(base)
    {
        return Err("Invalid marketplace deployment root".into());
    }
    let host = base.host_str().ok_or("Invalid marketplace URL")?;
    let loopback = host == "localhost"
        || host.trim_matches(['[', ']']).parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback());
    if !token.trim().is_empty() && base.scheme() != "https" && !loopback {
        return Err("Marketplace authentication requires HTTPS".into());
    }
    let origin = base.origin();
    let prefix = format!("{}/", base.path().trim_end_matches('/'));
    crate::reqwest_client_builder()
        .timeout(timeout)
        .connect_timeout(Duration::from_secs(10))
        .referer(false)
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            let next = attempt.url();
            if attempt.previous().len() > 5
                || next.origin() != origin
                || !next.username().is_empty()
                || next.password().is_some()
                || !next.path().starts_with(&prefix)
                || !safe_deployment_path(next)
            {
                attempt.stop()
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|_| "Failed to initialize marketplace client".into())
}

/// Limit decoded bytes, including chunked responses without Content-Length.
/// Server bodies, search terms, tokens and request URLs are not diagnostics.
pub async fn search_payload<T: serde::de::DeserializeOwned>(
    mut response: reqwest::Response,
) -> Result<T, String> {
    let too_large = "Marketplace search response exceeds 2 MiB";
    if response.content_length().is_some_and(|n| n > MAX_SEARCH_BYTES as u64) {
        return Err(too_large.into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "Could not read marketplace response")? {
        if chunk.len() > MAX_SEARCH_BYTES - bytes.len() {
            return Err(too_large.into());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| "Invalid marketplace search response".into())
}

/// skills.sh ids are relative path components, not URLs or escaped URLs.
pub fn skill_page_url(base_url: &str, raw_id: &str) -> Option<String> {
    let id = raw_id.strip_prefix('/').unwrap_or(raw_id);
    if id.contains(['%', '@', '?', '#', '\\', ':'])
        || id.contains("..")
        || id.chars().any(|c| c.is_control() || c.is_whitespace())
        || id.split('/').any(|part| part.is_empty() || part == ".")
    {
        return None;
    }
    let base = Url::parse(base_url).ok()?;
    if !matches!(base.scheme(), "http" | "https") || !base.username().is_empty()
        || base.password().is_some() || base.query().is_some() || base.fragment().is_some()
    {
        return None;
    }
    let joined = Url::parse(&format!("{}/{id}", base_url.trim_end_matches('/'))).ok()?;
    (joined.origin() == base.origin()).then(|| joined.to_string())
}

impl SkillHubClient {
    /// Accept the deployment root, including an optional reverse-proxy subpath.
    pub fn new(base: &str, token: &str) -> Result<Self, String> {
        let mut base = Url::parse(base.trim()).map_err(|_| "Invalid SkillHub URL")?;
        if !matches!(base.scheme(), "https" | "http")
            || base.host_str().is_none()
            || !base.username().is_empty()
            || base.password().is_some()
            || base.query().is_some()
            || base.fragment().is_some()
        {
            return Err("SkillHub URL must be an HTTP(S) deployment root without credentials, query or fragment".into());
        }
        base.set_path(&format!("{}/", base.path().trim_end_matches('/')));
        let client = market_client(&base, token, Duration::from_secs(60))?;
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
        // SkillHub's web route uses a namespace and skill slug, not the canonical coordinate.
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

    pub async fn search(&self, query: &str, limit: u32) -> Result<Vec<SearchItem>, String> {
        let (items, _) = self
            .search_inner(query, limit, &SkillHubFilter::default(), false)
            .await?;
        Ok(items)
    }

    pub async fn search_with_filter(
        &self,
        query: &str,
        limit: u32,
        filter: &SkillHubFilter,
    ) -> Result<(Vec<SearchItem>, SkillHubPageMeta), String> {
        self.search_inner(query, limit, filter, true).await
    }

    async fn search_inner(
        &self,
        query: &str,
        limit: u32,
        filter: &SkillHubFilter,
        include_rich: bool,
    ) -> Result<(Vec<SearchItem>, SkillHubPageMeta), String> {
        let trimmed = query.trim();
        let cat = filter
            .category
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "all");
        let sub_cat = filter
            .sub_category
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "all");
        let tag = filter
            .tag
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let sort = filter
            .sort
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let featured_only = filter.featured.unwrap_or(false);
        let page = filter.page.unwrap_or(0);

        let use_rankings = include_rich
            && trimmed.is_empty()
            && (cat.is_some()
                || sub_cat.is_some()
                || tag.is_some()
                || sort.is_some()
                || featured_only
                || page > 0);

        let response = if use_rankings {
            let board = if featured_only {
                "featured"
            } else {
                match sort {
                    Some("stars") => "stars",
                    Some("featured") => "featured",
                    _ => "hot",
                }
            };
            let mut params: Vec<(&str, String)> = vec![
                ("board", board.into()),
                ("limit", limit.min(60).to_string()),
                ("page", page.to_string()),
            ];
            if let Some(c) = cat {
                params.push(("category", c.into()));
            }
            if let Some(sc) = sub_cat {
                params.push(("subCategory", sc.into()));
            }
            if let Some(t) = tag {
                params.push(("tag", t.into()));
            }
            self.get("api/v1/rankings", &params).await?
        } else {
            let mut params: Vec<(&str, String)> = vec![
                ("q", trimmed.into()),
                ("limit", limit.to_string()),
                ("page", page.to_string()),
            ];
            if include_rich {
                params.push(("rich", "1".into()));
            }
            if let Some(c) = cat {
                params.push(("category", c.into()));
            }
            if let Some(sc) = sub_cat {
                params.push(("subCategory", sc.into()));
            }
            if let Some(t) = tag {
                params.push(("tag", t.into()));
            }
            if let Some(s) = sort {
                params.push(("sort", s.into()));
            }
            if featured_only {
                params.push(("featured", "1".into()));
            }
            self.get("api/v1/search", &params).await?
        };
        let mut payload: SearchResponse = search_payload(response).await?;
        payload.results.truncate(limit as usize);
        for item in &payload.results {
            validate_slug(&item.slug)?;
        }
        let meta = SkillHubPageMeta {
            total: payload.total,
            page: payload.page.or(Some(page)),
            has_more: payload.has_more,
        };
        Ok((payload.results, meta))
    }

    pub async fn fetch_categories(&self) -> Result<CategoriesResponse, String> {
        let response = self.get("api/v1/categories", &[]).await?;
        let payload: CategoriesResponse = search_payload(response).await?;
        for category in &payload.categories {
            if let Some(top_skills) = &category.top_skills {
                for skill in top_skills {
                    validate_slug(&skill.slug)?;
                }
            }
        }
        Ok(payload)
    }

    pub async fn fetch_collections(&self) -> Result<CollectionsResponse, String> {
        let response = self.get("api/v1/collections", &[]).await?;
        let payload: CollectionsResponse = search_payload(response).await?;
        for collection in &payload.collections {
            for skill in &collection.skills {
                validate_slug(&skill.slug)?;
            }
        }
        Ok(payload)
    }

    pub async fn fetch_detail(&self, slug: &str) -> Result<SkillDetailResponse, String> {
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
            .push(name);
        let response = self.get(url.as_str(), &[]).await?;
        let payload: SkillDetailResponse = search_payload(response).await?;
        validate_slug(&payload.slug)?;
        if let Some(related) = &payload.related_skills {
            for item in related {
                validate_slug(&item.slug)?;
            }
        }
        Ok(payload)
    }

    pub async fn download(&self, slug: &str) -> Result<Vec<u8>, String> {
        validate_slug(slug)?;
        // Use the native download route: canonical namespaces remain unambiguous, and
        // the compat redirect's root-relative Location cannot lose a deployment subpath.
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

pub fn portable_path_component(name: &str) -> bool {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.ends_with(['.', ' '])
        || name.contains(['\\', ':', '<', '>', '\"', '|', '?', '*'])
        || name.chars().any(char::is_control)
    {
        return false;
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        && !stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT")).is_some_and(|n| {
            matches!(n, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
        })
}

pub fn repository_coordinate(coordinate: &str) -> Result<(&str, &str), String> {
    let invalid = "Expected an owner/repository@skill coordinate";
    let (repo, skill) = coordinate.split_once('@').ok_or(invalid)?;
    let (owner, repository) = repo.split_once('/').ok_or(invalid)?;
    for part in [owner, repository, skill] {
        if !portable_path_component(part)
            || !part.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            || !part.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
        {
            return Err(invalid.into());
        }
    }
    Ok((repo, skill))
}

pub fn validate_slug(slug: &str) -> Result<(), String> {
    if !portable_path_component(slug)
        || slug.starts_with('.')
        || slug.contains(['/', '\\', ':', '#', '?', '@', '%'])
        || slug.split_once("--").is_some_and(|(namespace, name)| {
            !portable_path_component(namespace) || !portable_path_component(name) || name.starts_with('.')
        })
    {
        return Err("Invalid SkillHub skill coordinate".into());
    }
    Ok(())
}

/// Validate before writing any files. Reject traversal, links, duplicate paths and ZIP bombs.
pub fn unpack_package(bytes: &[u8]) -> Result<SkillPackage, String> {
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
    let mut seen_paths = std::collections::HashSet::new();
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
        let top = name.split('/').next().unwrap_or_default();
        if [ORIGIN_FILE, ".flint-skill-install.json", ".flint-import.json", ".openbitfun-import.json"]
            .iter().any(|reserved| top.eq_ignore_ascii_case(reserved))
        {
            return Err("SkillHub package contains reserved installation metadata".into());
        }
        total = total
            .checked_add(entry.size())
            .ok_or("SkillHub package size overflow")?;
        if total > MAX_EXTRACTED_BYTES {
            return Err("SkillHub extracted package exceeds 50 MiB".into());
        }
        let declared = entry.size();
        let mut content = Vec::new();
        entry
            .by_ref()
            .take(declared + 1)
            .read_to_end(&mut content)
            .map_err(|_| "Failed to read SkillHub ZIP entry")?;
        if content.len() as u64 != declared {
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

/// A project must not redirect its managed directory or skills child through
/// a symlink or Windows junction. The workspace itself may be a platform alias.
fn check_install_root(root: &Path) -> Result<(), String> {
    for path in root.ancestors().take(2) {
        let meta = match std::fs::symlink_metadata(path) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Err("Cannot inspect Skills directory".into()),
        };
        #[cfg(windows)]
        let linked = {
            use std::os::windows::fs::MetadataExt;
            meta.file_attributes() & 0x400 != 0
        };
        #[cfg(not(windows))]
        let linked = meta.is_symlink();
        if linked || !meta.is_dir() {
            return Err("Unsafe Skills directory".into());
        }
    }
    Ok(())
}

/// Stage outside the scanned Skills root. Never replace an existing installation.
pub fn install_package(
    root: &Path,
    slug: &str,
    files: &SkillPackage,
    origin: &str,
) -> Result<(), String> {
    validate_slug(slug)?;
    check_install_root(root)?;
    std::fs::create_dir_all(root).map_err(|e| format!("Failed to create Skills directory: {e}"))?;
    let target = root.join(slug);
    if target.symlink_metadata().is_ok() {
        return Err("Skill already exists in the selected directory".into());
    }
    let stage = tempfile::Builder::new()
        .prefix(".skillhub-")
        .tempdir_in(root.parent().ok_or("Skills directory must have a parent")?)
        .map_err(|e| format!("Failed to stage Skill: {e}"))?;
    files.write_to_stage(stage.path(), origin)?;
    check_install_root(root)?;
    std::fs::rename(stage.path(), &target).map_err(|e| format!("Failed to install Skill: {e}"))?;
    Ok(())
}

/// Used only for local paths on the serving host, never for remote workspace paths.
pub async fn read_installation_source(path: &Path) -> Option<String> {
    use tokio::io::AsyncReadExt;
    let file = tokio::fs::File::open(path.join(ORIGIN_FILE)).await.ok()?;
    let mut bytes = Vec::new();
    file.take(8193).read_to_end(&mut bytes).await.ok()?;
    if bytes.len() > 8192 {
        return None;
    }
    let marker: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    if marker.get("version")?.as_u64()? != 1 {
        return None;
    }
    let source = marker.get("installationSource")?.as_str()?;
    source.starts_with("skillhub:").then(|| source.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn package(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, bytes) in entries {
            zip.start_file(*name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(bytes).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    async fn server(
        responses: Vec<(u16, Vec<(&'static str, String)>, Vec<u8>)>,
    ) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let captured = requests.clone();
        tokio::spawn(async move {
            for (status, headers, body) in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut bytes = Vec::new();
                loop {
                    let mut buffer = [0; 1024];
                    let count = stream.read(&mut buffer).await.unwrap();
                    if count == 0 {
                        break;
                    }
                    bytes.extend_from_slice(&buffer[..count]);
                    if bytes.windows(4).any(|w| w == b"\r\n\r\n") {
                        break;
                    }
                }
                captured
                    .lock()
                    .unwrap()
                    .push(String::from_utf8(bytes).unwrap());
                let mut response = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Length: {}\r\nConnection: close\r\n",
                    body.len()
                );
                for (name, value) in headers {
                    response.push_str(&format!("{name}: {value}\r\n"));
                }
                response.push_str("\r\n");
                stream.write_all(response.as_bytes()).await.unwrap();
                stream.write_all(&body).await.unwrap();
            }
        });
        (format!("http://{address}/hub"), requests)
    }

    #[tokio::test]
    async fn search_matches_skillhub_controller_dto_and_preserves_subpath() {
        let body = br#"{"results":[{"slug":"team--review","displayName":"Code Review","summary":"Internal rules","version":"1.2.0","score":1,"updatedAt":0}]}"#;
        let (url, requests) = server(vec![(
            200,
            vec![("Content-Type", "application/json".into())],
            body.to_vec(),
        )])
        .await;
        let client = SkillHubClient::new(&url, "test-token").unwrap();
        let items = client.search("", 20).await.unwrap();
        assert_eq!(items[0].display_name, "Code Review");
        assert_eq!(items[0].summary.as_deref(), Some("Internal rules"));
        assert_eq!(
            client.detail_url(&items[0].slug).unwrap(),
            format!("{url}/space/team/review")
        );
        let request = &requests.lock().unwrap()[0];
        assert!(request.starts_with("GET /hub/api/v1/search?q=&limit=20&page=0 "));
        assert!(request
            .to_lowercase()
            .contains("authorization: bearer test-token"));
    }

    #[tokio::test]
    async fn authenticated_download_follows_skillhub_redirect_and_installs_supporting_files() {
        let bytes = package(&[
            (
                "SKILL.md",
                b"---\nname: review\ndescription: Internal review\n---\nReview",
            ),
            ("references/rules.md", b"Rules"),
        ]);
        let (url, requests) = server(vec![
            (
                302,
                vec![("Location", "/hub/artifacts/review.zip".into())],
                vec![],
            ),
            (200, vec![], bytes),
        ])
        .await;
        let client = SkillHubClient::new(&url, "test-token").unwrap();
        let bytes = client.download("team--review").await.unwrap();
        let files = unpack_package(&bytes).unwrap();
        let root = tempfile::tempdir().unwrap();
        let origin = client.installation_id("team--review").unwrap();
        install_package(root.path(), "team--review", &files, &origin).unwrap();
        let skill = root.path().join("team--review");
        assert_eq!(
            std::fs::read(skill.join("references/rules.md")).unwrap(),
            b"Rules"
        );
        assert_eq!(
            read_installation_source(&skill).await.as_deref(),
            Some(origin.as_str())
        );
        assert!(install_package(root.path(), "team--review", &files, &origin).is_err());
        let requests = requests.lock().unwrap();
        assert!(requests[0].starts_with("GET /hub/api/v1/skills/team/review/download "));
        assert!(requests.iter().all(|request| request
            .to_lowercase()
            .contains("authorization: bearer test-token")));
    }

    #[tokio::test]
    async fn errors_do_not_become_empty_results_or_leak_credentials() {
        for status in [401, 403, 500] {
            let (url, _) = server(vec![(status, vec![], b"secret-server-detail".to_vec())]).await;
            let error = SkillHubClient::new(&url, "test-token")
                .unwrap()
                .search("review", 20)
                .await
                .unwrap_err();
            assert!(!error.contains("test-token"));
            assert!(!error.contains("secret-server-detail"));
        }
        let (url, _) = server(vec![(
            200,
            vec![("Content-Type", "application/json".into())],
            br#"{"skills":[]}"#.to_vec(),
        )])
        .await;
        assert!(SkillHubClient::new(&url, "")
            .unwrap()
            .search("", 20)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn redirect_to_another_origin_makes_no_second_request() {
        let bytes = package(&[("SKILL.md", b"skill")]);
        let (artifact_url, requests) = server(vec![(200, vec![], bytes)]).await;
        let (url, _) = server(vec![(302, vec![("Location", artifact_url)], vec![])]).await;
        let error = SkillHubClient::new(&url, "test-token")
            .unwrap()
            .download("review")
            .await
            .unwrap_err();
        assert!(error.contains("302"));
        assert!(requests.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn search_stays_in_deployment_and_rejects_oversized_responses() {
        let (url, requests) = server(vec![
            (302, vec![("Location", "/other/api".into())], vec![]),
            (200, vec![], br#"{"results":[]}"#.to_vec()),
        ]).await;
        let client = SkillHubClient::new(&url, "test-token").unwrap();
        let error = client.search("private-query", 1).await.unwrap_err();
        assert!(error.contains("302"));
        assert!(!error.contains("private-query"));
        assert_eq!(requests.lock().unwrap().len(), 1);
        let (url, requests) = server(vec![
            (302, vec![("Location", "/hub/a%2f..%2fother".into())], vec![]),
            (200, vec![], br#"{"results":[]}"#.to_vec()),
        ]).await;
        let client = SkillHubClient::new(&url, "test-token").unwrap();
        assert!(client.search("private-query", 1).await.unwrap_err().contains("302"));
        assert_eq!(requests.lock().unwrap().len(), 1);
        let (url, _) = server(vec![(200, vec![], vec![b' '; MAX_SEARCH_BYTES + 1])]).await;
        let client = SkillHubClient::new(&url, "").unwrap();
        assert!(client.search("", 1).await.unwrap_err().contains("2 MiB"));
    }

    #[test]
    fn rejects_plaintext_credentials_and_embedded_path_syntax() {
        assert!(SkillHubClient::new("http://market.example", "test-token").is_err());
        for slug in ["team--..", "team--.", "team--", "--review", "team--%2f", ".hidden"] {
            assert!(validate_slug(slug).is_err());
        }
        for id in ["%2e%2e/other", "//elsewhere", "team/%2freview", "team/a?b"] {
            assert!(skill_page_url("https://market.example/hub", id).is_none());
        }
        for name in [".FLINT-SKILL-INSTALL.JSON", ".openbitfun-import.json", "COM¹.txt", "nul .txt"] {
            let bytes = package(&[("SKILL.md", b"skill"), (name, b"invalid")]);
            assert!(unpack_package(&bytes).is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn installation_refuses_symlinked_skills_and_managed_directories() {
        use std::os::unix::fs::symlink;
        let outside = tempfile::tempdir().unwrap();
        let files = unpack_package(&package(&[("SKILL.md", b"skill")])).unwrap();
        for link_parent in [true, false] {
            let workspace = tempfile::tempdir().unwrap();
            let managed = workspace.path().join(".flint");
            let root = managed.join("skills");
            if link_parent {
                symlink(outside.path(), &managed).unwrap();
            } else {
                std::fs::create_dir(&managed).unwrap();
                symlink(outside.path(), &root).unwrap();
            }
            assert!(install_package(&root, "review", &files, "skillhub:https://corp#review").is_err());
            assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 0);
        }
    }

    #[test]
    fn archive_preserves_executable_permissions_and_rejects_symlinks() {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file("SKILL.md", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(b"skill").unwrap();
        zip.start_file(
            "scripts/check.sh",
            zip::write::SimpleFileOptions::default().unix_permissions(0o755),
        )
        .unwrap();
        zip.write_all(b"#!/bin/sh\nexit 0\n").unwrap();
        let bytes = zip.finish().unwrap().into_inner();
        let files = unpack_package(&bytes).unwrap();
        let root = tempfile::tempdir().unwrap();
        install_package(
            root.path(),
            "review",
            &files,
            "skillhub:https://corp#review",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(root.path().join("review/scripts/check.sh"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o755
            );
        }
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file("SKILL.md", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(b"skill").unwrap();
        zip.add_symlink(
            "link",
            "../outside",
            zip::write::SimpleFileOptions::default(),
        )
        .unwrap();
        assert!(unpack_package(&zip.finish().unwrap().into_inner()).is_err());
    }

    #[test]
    fn marketplace_identity_rejects_stale_items_and_unsafe_coordinates() {
        let client = SkillHubClient::new("https://skills.example/hub/", "").unwrap();
        let id = client.installation_id("team--review").unwrap();
        assert_eq!(
            client.slug_from_installation_id(&id).unwrap(),
            "team--review"
        );
        let other = SkillHubClient::new("https://other.example", "").unwrap();
        assert!(other.slug_from_installation_id(&id).is_err());
        for slug in ["..", "../review", "review\\file", "review@latest"] {
            assert!(client.installation_id(slug).is_err());
        }
        for url in [
            "file:///tmp/hub",
            "https://user:token@skills.example",
            "https://skills.example?token=x",
        ] {
            assert!(SkillHubClient::new(url, "").is_err());
        }
    }

    #[test]
    fn zip_validation_rejects_traversal_case_collisions_and_missing_entrypoint() {
        for entries in [
            vec![
                ("../outside", b"bad".as_slice()),
                ("SKILL.md", b"skill".as_slice()),
            ],
            vec![
                ("C:\\outside", b"bad".as_slice()),
                ("SKILL.md", b"skill".as_slice()),
            ],
            vec![("rules.md", b"rules".as_slice())],
            vec![
                ("SKILL.md", b"skill".as_slice()),
                ("SKILL.md.", b"alias".as_slice()),
            ],
            vec![
                ("SKILL.md", b"skill".as_slice()),
                ("NUL", b"device".as_slice()),
            ],
            vec![
                ("SKILL.md", b"skill".as_slice()),
                ("skill.md", b"duplicate".as_slice()),
            ],
            vec![
                (ORIGIN_FILE, b"spoofed".as_slice()),
                ("SKILL.md", b"skill".as_slice()),
            ],
        ] {
            assert!(unpack_package(&package(&entries)).is_err());
        }
    }

    #[tokio::test]
    async fn search_with_filter_routes_rankings_and_search_with_rich_fields_and_pagination() {
        let rankings_body = br#"{"results":[{"slug":"team--top","displayName":"Top Skill","oneLiner":"Best tool","author":"acme","stars":1234,"featured":true,"globalRank":1,"categoryRank":1,"primaryCategory":"backend-arch","primaryCategoryName":"Backend","useCaseTags":["api"],"boardRank":1}],"total":40,"page":1,"hasMore":true}"#;
        let search_body = br#"{"results":[{"slug":"team--found","displayName":"Found Skill","summary":"Helpful"}],"total":1,"page":0,"hasMore":false}"#;
        let (url, requests) = server(vec![
            (
                200,
                vec![("Content-Type", "application/json".into())],
                rankings_body.to_vec(),
            ),
            (
                200,
                vec![("Content-Type", "application/json".into())],
                search_body.to_vec(),
            ),
        ])
        .await;
        let client = SkillHubClient::new(&url, "tok").unwrap();

        let (ranked, meta) = client
            .search_with_filter(
                "",
                20,
                &SkillHubFilter {
                    category: Some("backend-arch".into()),
                    sub_category: Some("smp_backend".into()),
                    sort: Some("stars".into()),
                    tag: Some("api".into()),
                    featured: Some(false),
                    page: Some(1),
                },
            )
            .await
            .unwrap();
        assert_eq!(ranked.len(), 1);
        assert_eq!(ranked[0].one_liner.as_deref(), Some("Best tool"));
        assert_eq!(ranked[0].stars, Some(1234));
        assert_eq!(ranked[0].featured, Some(true));
        assert_eq!(meta.total, Some(40));
        assert_eq!(meta.page, Some(1));
        assert_eq!(meta.has_more, Some(true));

        let (found, meta2) = client
            .search_with_filter(
                "found",
                20,
                &SkillHubFilter {
                    sub_category: Some("smp_backend".into()),
                    featured: Some(true),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(found[0].slug, "team--found");
        assert_eq!(meta2.has_more, Some(false));

        let captured = requests.lock().unwrap();
        assert!(captured[0].starts_with(
            "GET /hub/api/v1/rankings?board=stars&limit=20&page=1&category=backend-arch&subCategory=smp_backend&tag=api "
        ));
        assert!(captured[1].starts_with(
            "GET /hub/api/v1/search?q=found&limit=20&page=0&rich=1&subCategory=smp_backend&featured=1 "
        ));
    }

    #[tokio::test]
    async fn categories_collections_and_detail_enforce_size_limit_schema_and_slug_validation() {
        let categories_ok = br#"{"stats":{"total":10,"featured":2,"primaryCategories":10,"subCategories":44},"categories":[{"code":"backend-arch","name":"Backend","count":5,"subCategories":[{"code":"smp_backend","name":"Backend API","count":3}],"topSkills":[{"slug":"team--top","displayName":"Top","stars":999,"globalRank":1,"categoryRank":1,"featured":true}]}],"hotTags":[{"tag":"api","count":3}]}"#;
        let categories_bad_top_slug = br#"{"stats":{"total":10},"categories":[{"code":"backend-arch","name":"Backend","count":5,"topSkills":[{"slug":"../evil","displayName":"Evil"}]}],"hotTags":[]}"#;
        let collections_bad_slug = br#"{"collections":[{"id":"starter","name":"Starter","count":1,"skills":[{"slug":"../evil","displayName":"Bad"}]}]}"#;
        let detail_bad_related = br#"{"slug":"team--ok","displayName":"OK","relatedSkills":[{"slug":"team--..","displayName":"Traversal"}]}"#;
        let detail_ok = br#"{"slug":"team--ok","displayName":"OK","guide":{"whenToUse":["Now"],"samplePrompt":"Try it"},"relatedSkills":[{"slug":"team--peer","displayName":"Peer"}]}"#;
        let (url, _) = server(vec![
            (200, vec![], categories_ok.to_vec()),
            (200, vec![], categories_bad_top_slug.to_vec()),
            (200, vec![], br#"{"wrong":true}"#.to_vec()),
            (200, vec![], vec![b' '; MAX_SEARCH_BYTES + 1]),
            (200, vec![], collections_bad_slug.to_vec()),
            (200, vec![], detail_bad_related.to_vec()),
            (200, vec![], detail_ok.to_vec()),
        ])
        .await;
        let client = SkillHubClient::new(&url, "tok").unwrap();

        let cats = client.fetch_categories().await.unwrap();
        assert_eq!(cats.categories.len(), 1);
        assert_eq!(cats.categories[0].sub_categories.as_ref().unwrap().len(), 1);
        assert_eq!(cats.categories[0].top_skills.as_ref().unwrap()[0].slug, "team--top");
        assert_eq!(cats.hot_tags.len(), 1);
        assert!(client.fetch_categories().await.is_err());
        assert!(client.fetch_categories().await.is_err());
        assert!(client
            .fetch_categories()
            .await
            .unwrap_err()
            .contains("2 MiB"));
        assert!(client.fetch_collections().await.is_err());
        assert!(client.fetch_detail("team--ok").await.is_err());

        let detail = client.fetch_detail("team--ok").await.unwrap();
        assert_eq!(detail.slug, "team--ok");
        assert_eq!(
            detail
                .guide
                .as_ref()
                .and_then(|g| g.sample_prompt.as_deref()),
            Some("Try it")
        );
        assert_eq!(detail.related_skills.unwrap()[0].slug, "team--peer");
    }
}

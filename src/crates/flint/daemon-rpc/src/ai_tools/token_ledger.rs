//! Read-through migration: legacy producers keep ownership of their files. Daemon
//! writes are isolated in bounded daily pages, never into a legacy producer's lock domain.
use super::*;
use crate::config::FlintStorageRoots;
use std::io::ErrorKind;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CacheInputSemantics {
    /// `input_tokens` (and `cache_reported_input_tokens`) already includes `cached_tokens`.
    Inclusive,
    /// `input_tokens` (and `cache_reported_input_tokens`) excludes `cached_tokens` / `cache_write_tokens`.
    Exclusive,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredTokenUsageRecord {
    #[serde(default)]
    pub id: String,
    #[serde(default, alias = "attempt_id")]
    pub attempt_id: Option<String>,
    #[serde(default, alias = "request_id")]
    pub request_id: Option<String>,
    #[serde(default, alias = "model_config_id")]
    pub model_config_id: String,
    #[serde(default, alias = "effective_model_name")]
    pub effective_model_name: String,
    #[serde(default, alias = "response_model")]
    pub response_model: Option<String>,
    #[serde(default, alias = "provider_name")]
    pub provider_name: Option<String>,
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default, alias = "provider_instance_id")]
    pub provider_instance_id: Option<String>,
    #[serde(default)]
    pub endpoint: Option<String>,
    #[serde(default, alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default, alias = "assistant_id")]
    pub assistant_id: Option<String>,
    #[serde(default, alias = "channel_name")]
    pub channel_name: Option<String>,
    #[serde(default, alias = "binding_fingerprint")]
    pub binding_fingerprint: Option<String>,
    #[serde(default)]
    pub protocol: Option<String>,
    #[serde(default)]
    pub authentication: Option<String>,
    #[serde(default, alias = "engine_kind")]
    pub engine_kind: Option<String>,
    #[serde(default, alias = "session_id")]
    pub session_id: String,
    #[serde(default, alias = "turn_id")]
    pub turn_id: String,
    pub timestamp: DateTime<Utc>,
    #[serde(alias = "input_tokens")]
    pub input_tokens: u64,
    #[serde(alias = "output_tokens")]
    pub output_tokens: u64,
    #[serde(default, alias = "cached_tokens")]
    pub cached_tokens: u64,
    #[serde(default, alias = "cached_tokens_available")]
    pub cached_tokens_available: bool,
    #[serde(default, alias = "cache_reported_input_tokens")]
    pub cache_reported_input_tokens: Option<u64>,
    #[serde(default, alias = "cache_input_semantics")]
    pub cache_input_semantics: Option<CacheInputSemantics>,
    #[serde(default, alias = "cache_write_tokens")]
    pub cache_write_tokens: u64,
    #[serde(default, alias = "total_tokens")]
    pub total_tokens: u64,
    #[serde(default, alias = "is_subagent")]
    pub is_subagent: bool,
    #[serde(default)]
    pub failed: bool,
    #[serde(default, alias = "unknown_usage")]
    pub unknown_usage: bool,
}

impl StoredTokenUsageRecord {
    pub(super) fn has_cache_telemetry(&self) -> bool {
        self.cached_tokens_available || self.cache_reported_input_tokens.is_some()
    }

    pub(super) fn reported_input(&self) -> u64 {
        self.cache_reported_input_tokens
            .unwrap_or(if self.cached_tokens_available {
                self.input_tokens
            } else {
                0
            })
    }

    fn resolved_cache_semantics(&self) -> Option<CacheInputSemantics> {
        if let Some(semantics) = self.cache_input_semantics {
            return Some(semantics);
        }
        // For legacy records without an explicit tag, detect exclusive input strictly via
        // the exact token accounting identity (never via a `cached > input` cliff!).
        if self.cache_reported_input_tokens.is_none()
            && (self.cached_tokens > 0 || self.cache_write_tokens > 0)
            && self.total_tokens > 0
            && self
                .input_tokens
                .saturating_add(self.cached_tokens)
                .saturating_add(self.cache_write_tokens)
                .saturating_add(self.output_tokens)
                == self.total_tokens
        {
            return Some(CacheInputSemantics::Exclusive);
        }
        None
    }

    /// Returns `(comparable_cache_read, comparable_prompt_input)` only when the record
    /// carries valid, self-consistent cache telemetry (`read <= prompt_input` and `prompt_input > 0`).
    /// Distinguishes "no cache telemetry" from "Exclusive record whose fresh input is legitimately 0"
    /// (P0-10), while still rejecting explicit-zero or inconsistent Inclusive records.
    pub(super) fn comparable_cache_io(&self) -> Option<(u64, u64)> {
        if !self.has_cache_telemetry() {
            return None;
        }
        let raw_reported = self.reported_input();
        match self.resolved_cache_semantics() {
            Some(CacheInputSemantics::Exclusive) => {
                // In Exclusive semantics, `raw_reported` is fresh/uncached input only and may be 0
                // when 100% of the prompt came from cache.
                let denom = raw_reported
                    .saturating_add(self.cached_tokens)
                    .saturating_add(self.cache_write_tokens);
                (denom > 0).then_some((self.cached_tokens, denom))
            }
            Some(CacheInputSemantics::Inclusive) | None => {
                if raw_reported == 0 {
                    return None;
                }
                if self.cached_tokens <= raw_reported {
                    Some((self.cached_tokens, raw_reported))
                } else {
                    None
                }
            }
        }
    }

    pub(super) fn fresh_input(&self) -> u64 {
        let raw_reported = self.reported_input();
        match self.resolved_cache_semantics() {
            Some(CacheInputSemantics::Exclusive) => raw_reported,
            Some(CacheInputSemantics::Inclusive) | None => raw_reported
                .saturating_sub(self.cached_tokens)
                .saturating_sub(self.cache_write_tokens),
        }
    }

    fn parse(mut row: Value) -> Option<Self> {
        let explicit_total = get_u64(&row, &["totalTokens", "total_tokens"]).is_some();
        let reports_cache =
            get_bool(&row, &["cachedTokensAvailable", "cached_tokens_available"]).is_some();
        let details = row
            .as_object_mut()?
            .remove("token_details")
            .or_else(|| row.as_object_mut()?.remove("tokenDetails"));
        let ctx = details
            .as_ref()
            .and_then(|d| d.get("openbitfunModelRequest"));
        let mut r: Self = serde_json::from_value(row).ok()?;
        if let Some(ctx) = ctx {
            let channel = &ctx["channel"];
            let s = |v: &Value, keys: &[&str]| get_non_empty_str(v, keys).map(str::to_owned);
            r.attempt_id = r.attempt_id.or_else(|| s(ctx, &["attemptId"]));
            r.request_id = r.request_id.or_else(|| s(ctx, &["requestId"]));
            r.workspace_id = r.workspace_id.or_else(|| s(ctx, &["workspaceId"]));
            r.assistant_id = r.assistant_id.or_else(|| s(ctx, &["assistantId"]));
            r.channel_name = r.channel_name.or_else(|| s(channel, &["name"]));
            r.protocol = r.protocol.or_else(|| s(channel, &["protocol"]));
            r.provider_name = r
                .provider_name
                .or_else(|| s(channel, &["providerName", "provider"]))
                .or_else(|| s(&ctx["account"], &["provider"]));
            r.authentication = r.authentication.or_else(|| s(ctx, &["authentication"]));
            if r.model_config_id.is_empty() {
                r.model_config_id = s(channel, &["modelConfigId"]).unwrap_or_default();
            }
            r.response_model = r.response_model.or_else(|| s(ctx, &["responseModel"]));
            if r.effective_model_name.is_empty() {
                r.effective_model_name = s(ctx, &["requestedModel"])
                    .or_else(|| s(channel, &["model"]))
                    .unwrap_or_default();
            }
            r.binding_fingerprint = r
                .binding_fingerprint
                .or_else(|| s(channel, &["bindingFingerprint"]));
            r.unknown_usage |= ctx.get("usageKnown") == Some(&Value::Bool(false));
            r.failed |= ctx["outcome"] == "failed";
        }
        if !explicit_total {
            r.total_tokens = r.input_tokens.saturating_add(r.output_tokens);
        }
        if !reports_cache {
            r.cached_tokens_available =
                r.cached_tokens > 0 || r.cache_reported_input_tokens.is_some();
        }
        r.clear_unknown_counters();
        Some(r)
    }

    fn clear_unknown_counters(&mut self) {
        if self.unknown_usage {
            self.total_tokens = 0;
            self.input_tokens = 0;
            self.output_tokens = 0;
            self.cached_tokens = 0;
            self.cache_write_tokens = 0;
            self.cache_reported_input_tokens = None;
            self.cache_input_semantics = None;
            self.cached_tokens_available = false;
        }
    }

    fn strong_keys(&self) -> impl Iterator<Item = String> + '_ {
        [
            ("id", Some(self.id.as_str())),
            ("attempt", self.attempt_id.as_deref()),
        ]
        .into_iter()
        .filter_map(|(tag, s)| s.filter(|s| !s.is_empty()).map(|s| format!("{tag}:{s}")))
    }

    fn fingerprint(&self) -> String {
        serde_json::to_string(&(
            self.timestamp,
            &self.session_id,
            &self.effective_model_name,
            self.input_tokens,
            self.output_tokens,
        ))
        .expect("scalar usage identity")
    }
}

#[derive(Clone, Default)]
struct IndexedRecords {
    rows: Vec<StoredTokenUsageRecord>,
    strong: HashMap<String, usize>,
    weak: HashMap<String, usize>,
}

impl IndexedRecords {
    fn find(&self, r: &StoredTokenUsageRecord) -> Option<usize> {
        r.strong_keys()
            .find_map(|key| self.strong.get(&key).copied())
            .or_else(|| {
                let i = *self.weak.get(&r.fingerprint())?;
                // Two identified requests can legitimately have identical timing and counters.
                let other = &self.rows[i];
                let comparable_id = !r.id.is_empty() && !other.id.is_empty();
                let comparable_attempt = r.attempt_id.is_some() && other.attempt_id.is_some();
                (!comparable_id && !comparable_attempt).then_some(i)
            })
    }

    fn add(&mut self, r: StoredTokenUsageRecord) {
        let i = self.find(&r).unwrap_or(self.rows.len());
        for key in r.strong_keys() {
            self.strong.insert(key, i);
        }
        self.weak.entry(r.fingerprint()).or_insert(i);
        if let Some(existing) = self.rows.get_mut(i) {
            if existing.id.is_empty() {
                existing.id = r.id;
            }
            if existing.model_config_id.is_empty() {
                existing.model_config_id = r.model_config_id;
            }
            if existing.effective_model_name.is_empty() {
                existing.effective_model_name = r.effective_model_name;
            }
            if !existing.cached_tokens_available && r.cached_tokens_available {
                existing.cached_tokens_available = true;
                existing.cached_tokens = r.cached_tokens;
            }
            existing.cache_write_tokens = existing.cache_write_tokens.max(r.cache_write_tokens);
            macro_rules! fill { ($($field:ident),+) => { $(if existing.$field.is_none() { existing.$field = r.$field; })+ } }
            fill!(
                response_model,
                binding_fingerprint,
                attempt_id,
                request_id,
                workspace_id,
                assistant_id,
                channel_name,
                provider_name,
                group,
                provider_instance_id,
                endpoint,
                protocol,
                authentication,
                engine_kind,
                cache_reported_input_tokens,
                cache_input_semantics
            );
        } else {
            self.rows.push(r);
        }
    }
}

#[derive(Clone, Eq, PartialEq)]
struct Stamp(u64, SystemTime);

fn stamp(path: &Path) -> Result<Option<Stamp>, String> {
    match fs::metadata(path) {
        Ok(m) => Ok(Some(Stamp(
            m.len(),
            m.modified().map_err(|e| e.to_string())?,
        ))),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Cannot inspect {}: {e}", path.display())),
    }
}

fn entries(path: &Path) -> Result<Vec<fs::DirEntry>, String> {
    match fs::read_dir(path) {
        Ok(it) => it.collect::<Result<_, _>>().map_err(|e| e.to_string()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(format!("Cannot list {}: {e}", path.display())),
    }
}

fn date_name(s: &str) -> bool {
    s.len() == 10 && NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok()
}

struct Page {
    stamp: Stamp,
    rows: Vec<StoredTokenUsageRecord>,
}

fn read_page(path: &Path) -> Result<Vec<StoredTokenUsageRecord>, String> {
    let bytes = fs::read(path).map_err(|e| format!("Cannot read {}: {e}", path.display()))?;
    let parsed = serde_json::from_slice::<Value>(&bytes);
    let mut doc = match parsed {
        Ok(v) => v,
        Err(e) => {
            log::warn!(
                "Skipping malformed token usage file {}: {e}",
                path.display()
            );
            return Ok(vec![]);
        }
    };
    let rows = if doc.is_array() {
        doc.as_array_mut()
    } else {
        doc.get_mut("records").and_then(Value::as_array_mut)
    };
    let mut result = Vec::new();
    if let Some(rows) = rows {
        let count = rows.len();
        result.extend(rows.drain(..).filter_map(StoredTokenUsageRecord::parse));
        if result.len() != count {
            log::warn!(
                "Skipped {} malformed token usage entries in {}",
                count - result.len(),
                path.display()
            );
        }
    }
    Ok(result)
}

// Resolve only session IDs present in the ledger. Never scan turn transcripts or infer
// ownership from the current engine/model. Conflicting copies stay unattributed.
fn session_owners(projects: &Path, ids: &HashSet<&str>) -> HashMap<String, Option<String>> {
    let mut owners = HashMap::new();
    if ids.is_empty() {
        return owners;
    }
    let list = |p: &Path| {
        entries(p).unwrap_or_else(|e| {
            log::warn!("Usage ownership metadata unavailable: {e}");
            Vec::new()
        })
    };
    for bucket in list(projects) {
        if !bucket.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        for entry in list(&bucket.path().join("sessions")) {
            let name = entry.file_name();
            let Some(id) = name.to_str().filter(|id| ids.contains(*id)) else {
                continue;
            };
            if !entry.file_type().is_ok_and(|t| t.is_dir()) {
                continue;
            }
            let meta = fs::read(entry.path().join("metadata.json"))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
            let Some(meta) = meta.filter(|m| get_str(m, &["sessionId", "session_id"]) == Some(id))
            else {
                continue;
            };
            if let Some(ws) = get_non_empty_str(&meta, &["workspaceId", "workspace_id"]) {
                let owner = owners
                    .entry(id.to_string())
                    .or_insert_with(|| Some(ws.to_string()));
                if owner.as_deref() != Some(ws) {
                    *owner = None;
                }
            }
        }
    }
    owners
}

pub(super) struct Ledger {
    base: PathBuf,
    projects: PathBuf,
    pages: BTreeMap<PathBuf, Page>,
    index: Option<Arc<IndexedRecords>>,
    owners: HashMap<String, Option<String>>,
    catalog_stamp: Option<Stamp>,
    assistant_ids: HashMap<String, String>,
    reset_stamp: Option<Stamp>,
    removed: BTreeSet<String>,
}

impl Ledger {
    pub(super) fn new(base: PathBuf) -> Self {
        let env = FlintStorageRoots::from_env();
        let roots = if env.user_root == base {
            env
        } else {
            FlintStorageRoots::from_user_root(base.clone())
        };
        Self {
            base,
            projects: roots.projects_root_dir(),
            pages: BTreeMap::new(),
            index: None,
            catalog_stamp: None,
            assistant_ids: HashMap::new(),
            owners: HashMap::new(),
            reset_stamp: None,
            removed: BTreeSet::new(),
        }
    }

    fn dir(&self) -> PathBuf {
        self.base.join("data/token_usage/daemon-records")
    }
    fn reset_path(&self) -> PathBuf {
        self.dir().join("reset.json")
    }

    // The async API shares one instance, but two daemon processes (or stores)
    // rooted at the same directory must not race their read-modify-rename.
    fn writer_lock(&self) -> Result<fs::File, String> {
        fs::create_dir_all(self.dir()).map_err(|e| e.to_string())?;
        let file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.dir().join(".writer.lock"))
            .map_err(|e| e.to_string())?;
        file.lock()
            .map_err(|e| format!("Cannot lock token usage ledger: {e}"))?;
        Ok(file)
    }

    fn files(&self) -> Result<Vec<PathBuf>, String> {
        let mut paths = vec![self.base.join("token_usage.json")];
        for dir in [
            "data/token_usage/records",
            "token_usage/records",
            "data/token_usage/daemon-records",
        ] {
            let native = dir.ends_with("daemon-records");
            for e in entries(&self.base.join(dir))? {
                let name = e.file_name();
                let stem = name.to_str().and_then(|s| s.strip_suffix(".json"));
                let day = if native {
                    stem.and_then(|s| s.split_once('.'))
                        .filter(|(_, n)| n.len() == 8 && n.bytes().all(|c| c.is_ascii_digit()))
                        .map(|(d, _)| d)
                } else {
                    stem
                };
                if day.is_some_and(date_name) && e.file_type().map_err(|e| e.to_string())?.is_file()
                {
                    paths.push(e.path());
                }
            }
        }
        Ok(paths)
    }

    fn refresh(&mut self) -> Result<(), String> {
        let reset_stamp = stamp(&self.reset_path())?;
        if self.reset_stamp != reset_stamp {
            self.removed = match &reset_stamp {
                Some(_) => {
                    serde_json::from_slice(&fs::read(self.reset_path()).map_err(|e| e.to_string())?)
                        .map_err(|e| format!("Unreadable token usage reset index: {e}"))?
                }
                None => BTreeSet::new(),
            };
            self.reset_stamp = reset_stamp;
            self.index = None;
        }
        let mut seen = HashSet::new();
        for path in self.files()? {
            let Some(stamp) = stamp(&path)? else {
                continue;
            };
            seen.insert(path.clone());
            if self.pages.get(&path).is_some_and(|p| p.stamp == stamp) {
                continue;
            }
            let rows = read_page(&path)?;
            self.pages.insert(path, Page { stamp, rows });
            self.index = None;
        }
        if self.pages.len() != seen.len() {
            self.pages.retain(|p, _| seen.contains(p));
            self.index = None;
        }
        let catalog_path = self.base.join("data/workspace_data.json");
        let catalog_stamp = stamp(&catalog_path)?;
        if self.catalog_stamp != catalog_stamp {
            let catalog = catalog_stamp
                .as_ref()
                .and_then(|_| fs::read(&catalog_path).ok())
                .and_then(|v| serde_json::from_slice::<Value>(&v).ok());
            self.assistant_ids = catalog
                .as_ref()
                .and_then(|c| c["workspaces"].as_object())
                .into_iter()
                .flatten()
                .filter_map(|(ws, info)| {
                    Some((
                        ws.clone(),
                        get_non_empty_str(info, &["assistantId", "assistant_id"])?.into(),
                    ))
                })
                .collect();
            self.catalog_stamp = catalog_stamp;
            self.index = None;
        }
        if self.index.is_none() {
            let mut index = IndexedRecords::default();
            for r in self.pages.values().flat_map(|p| &p.rows) {
                let masked = r.strong_keys().any(|k| self.removed.contains(&k))
                    || self.removed.contains(&r.fingerprint());
                if !masked {
                    index.add(r.clone());
                }
            }
            let missing = index
                .rows
                .iter()
                .filter(|r| r.workspace_id.is_none() && !self.owners.contains_key(&r.session_id))
                .map(|r| r.session_id.as_str())
                .filter(|s| !s.is_empty())
                .collect::<HashSet<_>>();
            self.owners.extend(session_owners(&self.projects, &missing));
            for r in &mut index.rows {
                if r.workspace_id.is_none() {
                    r.workspace_id = self.owners.get(&r.session_id).cloned().flatten();
                }
                if r.assistant_id.is_none() {
                    r.assistant_id = r
                        .workspace_id
                        .as_ref()
                        .and_then(|id| self.assistant_ids.get(id))
                        .cloned();
                }
            }
            self.index = Some(Arc::new(index));
        }
        Ok(())
    }

    fn index(&self) -> &IndexedRecords {
        self.index.as_deref().expect("refreshed ledger")
    }

    pub(super) fn record(
        &mut self,
        mut r: StoredTokenUsageRecord,
    ) -> Result<(StoredTokenUsageRecord, bool), String> {
        let _lock = self.writer_lock()?;
        self.refresh()?;
        r.clear_unknown_counters();
        if let Some(i) = self.index().find(&r) {
            return Ok((self.index().rows[i].clone(), false));
        }
        if r.strong_keys().any(|k| self.removed.contains(&k))
            || self.removed.contains(&r.fingerprint())
        {
            return Ok((r, false));
        }
        if r.total_tokens == 0 {
            r.total_tokens = r.input_tokens.saturating_add(r.output_tokens);
        }
        if r.workspace_id.is_none() && !r.session_id.is_empty() {
            if !self.owners.contains_key(&r.session_id) {
                self.owners.extend(session_owners(
                    &self.projects,
                    &HashSet::from([r.session_id.as_str()]),
                ));
            }
            r.workspace_id = self.owners.get(&r.session_id).cloned().flatten();
        }
        if r.assistant_id.is_none() {
            r.assistant_id = r
                .workspace_id
                .as_ref()
                .and_then(|id| self.assistant_ids.get(id))
                .cloned();
        }
        if r.id.is_empty() {
            r.id = format!("usage-{}", Uuid::new_v4().simple());
        }
        let dir = self.dir();
        let day = r.timestamp.format("%Y-%m-%d");
        let prefix = format!("{day}.");
        let current = self.pages.keys().rev().find(|p| {
            p.parent() == Some(&dir)
                && p.file_name()
                    .and_then(|s| s.to_str())
                    .is_some_and(|s| s.starts_with(&prefix))
        });
        let mut path = current
            .cloned()
            .unwrap_or_else(|| dir.join(format!("{day}.00000000.json")));
        let mut doc = if current.is_some() {
            let bytes = fs::read(&path).map_err(|e| e.to_string())?;
            // Never overwrite an unreadable page; roll to a fresh segment.
            serde_json::from_slice::<Value>(&bytes).ok()
        } else {
            None
        };
        if current.is_some()
            && !doc
                .as_ref()
                .filter(|d| d["version"] == TOKEN_USAGE_STORE_VERSION)
                .and_then(|d| d["records"].as_array())
                .is_some_and(|rows| rows.len() < TOKEN_USAGE_PAGE_SIZE)
        {
            let seq = path
                .file_stem()
                .and_then(|n| n.to_str())
                .and_then(|s| s.split_once('.'))
                .and_then(|(_, n)| n.parse::<u32>().ok())
                .ok_or("Invalid token page number")?;
            path = dir.join(format!("{day}.{:08}.json", seq + 1));
            doc = None;
        }
        let mut doc = doc.unwrap_or_else(
            || serde_json::json!({"version": TOKEN_USAGE_STORE_VERSION, "records": []}),
        );
        doc["records"]
            .as_array_mut()
            .ok_or("Invalid usage page")?
            .push(serialize_json(&r, "usage entry")?);
        atomic_write_json(&path, &doc)?;
        let stamp = stamp(&path)?.ok_or("Missing token usage page after write")?;
        let page = self.pages.entry(path).or_insert_with(|| Page {
            stamp: stamp.clone(),
            rows: vec![],
        });
        page.stamp = stamp;
        page.rows.push(r.clone());
        Arc::make_mut(self.index.as_mut().expect("refreshed ledger")).add(r.clone());
        Ok((r, true))
    }

    pub(super) fn reset(&mut self, session_id: Option<&str>) -> Result<(usize, usize), String> {
        let _lock = self.writer_lock()?;
        self.refresh()?;
        let mut removed = self.removed.clone();
        let index = self.index();
        let selected = |i: usize| session_id.is_none_or(|s| s == index.rows[i].session_id);
        let count = (0..index.rows.len()).filter(|&i| selected(i)).count();
        let remaining = index.rows.len() - count;
        removed.extend(
            index
                .strong
                .iter()
                .filter(|(_, i)| selected(**i))
                .map(|(key, _)| key.clone()),
        );
        for row in self.pages.values().flat_map(|p| &p.rows) {
            if row.strong_keys().next().is_none() && index.find(row).is_some_and(selected) {
                removed.insert(row.fingerprint());
            }
        }
        if count > 0 {
            atomic_write_json(
                &self.reset_path(),
                &serialize_json(&removed, "usage reset index")?,
            )?;
            self.index = None;
            self.reset_stamp = None;
        }
        Ok((count, remaining))
    }
}

impl AiToolsStore {
    async fn with_ledger<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Ledger) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let ledger = self.token_ledger.clone();
        tokio::task::spawn_blocking(move || {
            let mut guard = ledger.lock().map_err(|_| "Token usage lock poisoned")?;
            f(&mut guard)
        })
        .await
        .map_err(|e| format!("Token usage task failed: {e}"))?
    }

    pub async fn record_token_usage_entry(
        &self,
        record: StoredTokenUsageRecord,
        events: Option<&DaemonEventBus>,
    ) -> Result<StoredTokenUsageRecord, String> {
        let (record, inserted) = self.with_ledger(move |l| l.record(record)).await?;
        if let Some(bus) = events.filter(|_| inserted) {
            bus.emit(
                "token_usage://recorded",
                serialize_json(&record, "usage event")?,
            );
        }
        Ok(record)
    }

    pub async fn record_token_usage(
        &self,
        record: StoredTokenUsageRecord,
        events: &DaemonEventBus,
    ) -> Result<StoredTokenUsageRecord, String> {
        self.record_token_usage_entry(record, Some(events)).await
    }

    pub(super) async fn reset_usage(
        &self,
        session: Option<String>,
    ) -> Result<(usize, usize), String> {
        self.with_ledger(move |l| l.reset(session.as_deref())).await
    }

    async fn usage_index(&self) -> Result<Arc<IndexedRecords>, String> {
        self.with_ledger(|l| {
            l.refresh()?;
            Ok(l.index.clone().expect("refreshed ledger"))
        }).await
    }

    /// One batch over the same deduplicated snapshot as the dashboard, never one
    /// statistics query per session, nor a scan of conversation transcripts.
    pub(crate) async fn session_usage_summaries(
        &self,
        ids: HashMap<String, Option<String>>,
    ) -> Result<HashMap<String, (u64, Option<String>)>, String> {
        let index = self.usage_index().await?;
        tokio::task::spawn_blocking(move || {
            let mut summaries = HashMap::new();
            let mut latest = HashMap::new();
            for row in &index.rows {
                let Some(workspace) = ids.get(&row.session_id) else { continue };
                if row.is_subagent || row.unknown_usage
                    || workspace.as_ref().zip(row.workspace_id.as_ref()).is_some_and(|(a,b)| a != b)
                {
                    continue;
                }
                let (total, model) = summaries.entry(row.session_id.clone()).or_insert((0u64, None));
                *total = total.saturating_add(row.total_tokens);
                let name = row.response_model.as_deref().filter(|s| !s.is_empty())
                    .unwrap_or(&row.effective_model_name);
                if !name.is_empty() && latest.get(&row.session_id).is_none_or(|t| *t <= row.timestamp) {
                    *model = Some(name.to_owned());
                    latest.insert(&row.session_id, row.timestamp);
                }
            }
            summaries
        }).await.map_err(|e| format!("Session usage task failed: {e}"))
    }

    pub async fn get_token_usage_statistics(&self, req: &Value) -> Result<UsageStatistics, String> {
        let models = load_configured_models_map(&self.config_store).await;
        let index = self.usage_index().await?;
        let req = req.clone();
        tokio::task::spawn_blocking(move || {
            super::token_stats::aggregate(&index.rows, &models, &req)
        })
        .await
        .map_err(|e| format!("Usage statistics task failed: {e}"))?
    }
}

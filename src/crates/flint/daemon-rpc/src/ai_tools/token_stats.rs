//! All dimensions, including the main/sub split and local-hour profile, are projected
//! from the same filtered records. No join by display-name affinity or global ratios.
use super::*;
use chrono::{LocalResult, NaiveDateTime, TimeZone};
use chrono_tz::Tz;

#[derive(Clone, Default, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UsageCounters {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
    pub cache_write_tokens: u64,
    pub cache_reported_input_tokens: u64,
    pub cache_comparable_read_tokens: u64,
    pub cache_comparable_input_tokens: u64,
    /// Raw `input_tokens` contributed ONLY by records that entered comparable cache telemetry (same unit as `input_tokens`).
    pub cache_comparable_raw_input_tokens: u64,
    /// Number of requests excluded from comparable cache telemetry (unreported or inconsistent semantics).
    pub cache_uncomparable_requests: u32,
    pub tokens: u64,
    pub requests: u32,
}

impl UsageCounters {
    fn add(&mut self, r: &StoredTokenUsageRecord) {
        self.input_tokens = self.input_tokens.saturating_add(r.input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(r.output_tokens);
        self.cached_tokens = self.cached_tokens.saturating_add(r.cached_tokens);
        self.cache_write_tokens = self.cache_write_tokens.saturating_add(r.cache_write_tokens);
        self.cache_reported_input_tokens = self
            .cache_reported_input_tokens
            .saturating_add(r.reported_input());
        if let Some((comp_read, comp_input)) = r.comparable_cache_io() {
            self.cache_comparable_read_tokens = self
                .cache_comparable_read_tokens
                .saturating_add(comp_read);
            self.cache_comparable_input_tokens = self
                .cache_comparable_input_tokens
                .saturating_add(comp_input);
            // Count raw input coverage capped by reported_input if explicit partial reported_input was set (< input_tokens)
            let covered_raw = if let Some(explicit_reported) = r.cache_reported_input_tokens {
                explicit_reported.min(r.input_tokens)
            } else {
                r.input_tokens
            };
            self.cache_comparable_raw_input_tokens = self
                .cache_comparable_raw_input_tokens
                .saturating_add(covered_raw);
        } else {
            self.cache_uncomparable_requests = self.cache_uncomparable_requests.saturating_add(1);
        }
        self.tokens = self.tokens.saturating_add(r.total_tokens);
        self.requests = self.requests.saturating_add(1);
    }

    fn rate(&self) -> Option<f64> {
        (self.cache_comparable_input_tokens > 0).then(|| {
            (self.cache_comparable_read_tokens as f64 / self.cache_comparable_input_tokens as f64)
                .clamp(0.0, 1.0)
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageStatisticsEntry {
    pub key: String,
    pub name: String,
    pub provider_name: Option<String>,
    pub attribution_status: UsageAttributionStatus,
    #[serde(default)]
    pub unknown_usage_requests: u32,
    #[serde(flatten)]
    pub counts: UsageCounters,
    pub cache_hit_rate: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authentication: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_cost_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sessions: Option<usize>,
}

type Groups = BTreeMap<String, UsageStatisticsEntry>;

fn add(
    groups: &mut Groups,
    key: &str,
    name: &str,
    provider: Option<&str>,
    status: UsageAttributionStatus,
    auth: Option<&str>,
    r: &StoredTokenUsageRecord,
) {
    let entry = groups
        .entry(key.to_owned())
        .or_insert_with(|| UsageStatisticsEntry {
            key: key.into(),
            name: name.into(),
            provider_name: provider.map(str::to_owned),
            attribution_status: status,
            unknown_usage_requests: 0,
            counts: UsageCounters::default(),
            cache_hit_rate: None,
            reference_cost_usd: None,
            sessions: None,
            authentication: auth.map(str::to_owned),
        });
    if r.unknown_usage {
        entry.unknown_usage_requests = entry.unknown_usage_requests.saturating_add(1);
    }
    entry.counts.add(r);
    entry.cache_hit_rate = entry.counts.rate();
}

fn ranked(map: Groups) -> Vec<UsageStatisticsEntry> {
    let mut v: Vec<_> = map.into_values().collect();
    v.sort_by(|a, b| {
        b.counts
            .tokens
            .cmp(&a.counts.tokens)
            .then_with(|| a.key.cmp(&b.key))
    });
    v
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRoute {
    pub channel_key: String,
    pub assistant_key: String,
    #[serde(flatten)]
    pub model: UsageStatisticsEntry,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageChannel {
    #[serde(flatten)]
    pub entry: UsageStatisticsEntry,
    #[serde(default)]
    pub models: Vec<UsageStatisticsEntry>,
    pub protocol: Option<String>,
}

fn local_start(
    tz: Tz,
    wall: NaiveDateTime,
    hour_at: Option<DateTime<Utc>>,
) -> Result<DateTime<Utc>, String> {
    let start = match tz.from_local_datetime(&wall) {
        LocalResult::Single(t) => t,
        LocalResult::Ambiguous(a, b) => {
            if hour_at.is_some_and(|t| b <= t) {
                b
            } else {
                a
            }
        }
        LocalResult::None => chrono_tz::GapInfo::new(&wall, &tz)
            .and_then(|gap| gap.end)
            .ok_or_else(|| format!("Invalid calendar boundary {wall} in {tz}"))?,
    };
    Ok(start.with_timezone(&Utc))
}

fn time_bounds(
    req: &Value,
    tz: Tz,
) -> Result<(Option<DateTime<Utc>>, Option<DateTime<Utc>>), String> {
    let now = Utc::now();
    let today = now.with_timezone(&tz).date_naive();
    let parse = |s: &str| {
        DateTime::parse_from_rfc3339(s)
            .map(|t| t.with_timezone(&Utc))
            .map_err(|e| format!("Invalid usage timestamp: {e}"))
    };
    let range = get_str(req, &["timeRange", "time_range"]).unwrap_or("last24Hours");
    let date = match range {
        "all" => return Ok((None, None)),
        "today" => today,
        "thisWeek" => today - Duration::days(today.weekday().num_days_from_monday().into()),
        "thisMonth" => today.with_day(1).ok_or("Invalid month start")?,
        "custom" => {
            let start = parse(get_str(req, &["start"]).ok_or("Missing custom range start")?)?;
            let end = get_str(req, &["end"])
                .map(parse)
                .transpose()?
                .unwrap_or(now);
            if end <= start {
                return Err("custom time range end must be after start".into());
            }
            return Ok((Some(start), Some(end)));
        }
        _ => return Ok((Some(now - Duration::hours(24)), Some(now))),
    };
    Ok((
        Some(local_start(
            tz,
            date.and_hms_opt(0, 0, 0).ok_or("Invalid midnight")?,
            None,
        )?),
        Some(now),
    ))
}

fn canonical_channel_identity<'a>(r: &'a StoredTokenUsageRecord) -> Option<(String, &'a str)> {
    if let Some(name) = r
        .channel_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        // Aggregate all models and historical bindings under the same named source/channel,
        // while keeping ACP engines isolated from any custom HTTP proxy sharing the same name.
        let is_acp = r.protocol.as_deref().is_some_and(|p| {
            p.eq_ignore_ascii_case("acp") || p.to_ascii_lowercase().starts_with("acp:")
        });
        let normalized = name.to_ascii_lowercase();
        let key = if is_acp {
            format!("channel:acp:{normalized}")
        } else {
            format!("channel:{normalized}")
        };
        return Some((key, name));
    }
    if let Some(e) = r
        .endpoint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some((format!("endpoint:{e}"), e));
    }
    if let Some(p) = r
        .provider_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some((format!("provider:{}", p.to_ascii_lowercase()), p));
    }
    None
}

pub(super) fn aggregate(
    records: &[StoredTokenUsageRecord],
    models: &HashMap<String, ModelConfigMeta>,
    req: &Value,
) -> Result<UsageStatistics, String> {
    let tz = get_non_empty_str(req, &["timeZone", "time_zone"])
        .unwrap_or("UTC")
        .parse::<Tz>()
        .map_err(|e| format!("Invalid IANA time zone: {e}"))?;
    let (start, end) = time_bounds(req, tz)?;
    let granularity = if req["granularity"] == "day" {
        UsageGranularity::Day
    } else {
        UsageGranularity::Hour
    };
    let include_subagent = get_bool(req, &["includeSubagent", "include_subagent"]).unwrap_or(false);
    let query = get_non_empty_str(req, &["filterQuery", "filter_query"]).map(str::to_lowercase);
    let kind = get_str(req, &["filterKind", "filter_kind"]).unwrap_or("all");
    let assistant = get_non_empty_str(req, &["assistantId", "assistant_id"]);
    let workspace = get_non_empty_str(req, &["workspaceId", "workspace_id"]);
    let channel = get_non_empty_str(req, &["channelKey"]);
    let session = get_non_empty_str(req, &["sessionId", "session_id"]);
    let mut total = UsageCounters::default();
    let (mut main, mut failed) = (0u64, 0u32);
    let mut fresh_input_tokens = 0u64;
    let mut sessions = HashSet::new();
    let mut owner_sessions: HashMap<&str, HashSet<&str>> = HashMap::new();
    let mut unknown_usage_requests = 0u32;
    let (mut by_model, mut by_group, mut by_endpoint, mut by_assistant, mut by_channel) = (
        Groups::new(),
        Groups::new(),
        Groups::new(),
        Groups::new(),
        Groups::new(),
    );
    let mut unrouted_models = Groups::new();
    let mut channel_models: BTreeMap<String, Groups> = BTreeMap::new();
    let mut protocols = HashMap::new();
    let mut routes: BTreeMap<(String, String), Groups> = BTreeMap::new();
    let mut buckets: BTreeMap<DateTime<Utc>, UsageCounters> = BTreeMap::new();
    let mut hour_of_day = [0u64; 24];
    for r in records {
        if (!include_subagent && r.is_subagent)
            || start.is_some_and(|s| r.timestamp < s)
            || end.is_some_and(|e| r.timestamp > e)
            || session.is_some_and(|s| s != r.session_id)
        {
            continue;
        }
        let owner = r
            .assistant_id
            .as_deref()
            .filter(|s| !s.is_empty())
            .or(r.workspace_id.as_deref().filter(|s| !s.is_empty()));
        if assistant.is_some() {
            if owner != assistant
                && !(r.assistant_id.is_none()
                    && workspace.is_some()
                    && r.workspace_id.as_deref() == workspace)
            {
                continue;
            }
        } else if workspace.is_some() && r.workspace_id.as_deref() != workspace {
            continue;
        }
        let meta = models.get(&r.model_config_id);
        let status = if meta.is_some() {
            UsageAttributionStatus::Resolved
        } else if r.model_config_id.is_empty() {
            UsageAttributionStatus::ConfigIdMissing
        } else {
            UsageAttributionStatus::ConfigMissing
        };
        let model = r
            .response_model
            .as_deref()
            .unwrap_or(&r.effective_model_name);
        let model = if model.is_empty() { "Unknown" } else { model };
        let frozen_model = r.response_model.is_some()
            || (r.channel_name.is_some() && !r.effective_model_name.is_empty());
        let model_display = if frozen_model {
            model
        } else {
            meta.map(|m| m.name.as_str()).unwrap_or(model)
        };
        let provider = r
            .provider_name
            .as_deref()
            .or(r.channel_name.as_deref())
            .or_else(|| meta.and_then(|m| m.provider.as_deref()));
        let endpoint = r
            .endpoint
            .as_deref()
            .or_else(|| meta.and_then(|m| m.endpoint.as_deref()));
        let ch = canonical_channel_identity(r);
        if channel.is_some_and(|key| !ch.as_ref().is_some_and(|(k, _)| k == key)) {
            continue;
        }
        if let Some(q) = &query {
            let contains = |s: &str| s.to_lowercase().contains(q.as_str());
            let m = contains(model)
                || contains(&r.effective_model_name)
                || contains(model_display)
                || contains(&r.model_config_id);
            let p = provider.is_some_and(contains);
            let matches = match kind {
                "provider" => p,
                "model" => m,
                _ => {
                    m || p
                        || endpoint.is_some_and(contains)
                        || ch.as_ref().is_some_and(|(_, s)| contains(s))
                }
            };
            if !matches {
                continue;
            }
        }
        total.add(r);
        fresh_input_tokens = fresh_input_tokens.saturating_add(r.fresh_input());
        if r.unknown_usage {
            unknown_usage_requests = unknown_usage_requests.saturating_add(1);
        }
        if !r.is_subagent {
            main = main.saturating_add(r.total_tokens);
        }
        if r.failed {
            failed = failed.saturating_add(1);
        }
        if !r.session_id.is_empty() {
            sessions.insert(&r.session_id);
        }
        let model_key = if r.model_config_id.is_empty() {
            model
        } else {
            &r.model_config_id
        };
        let frozen_key;
        let key = if frozen_model || r.provider_name.is_some() {
            frozen_key = serde_json::to_string(&(model_key, model, provider))
                .expect("scalar model identity");
            &frozen_key
        } else {
            model_key
        };
        add(&mut by_model, key, model_display, provider, status, None, r);
        let p = r.group.as_deref().or(provider).unwrap_or("Unknown");
        let group_key = r.provider_instance_id.as_ref().map(|id| format!("provider:{id}"));
        add(&mut by_group, group_key.as_deref().unwrap_or(p), p, None, status, None, r);
        let e = endpoint.unwrap_or("default");
        add(&mut by_endpoint, e, e, provider, status, None, r);
        if let Some(id) = owner {
            add(&mut by_assistant, id, id, None, status, None, r);
            if !r.session_id.is_empty() {
                owner_sessions.entry(id).or_default().insert(&r.session_id);
            }
        }
        // Never combine subscriptions and metered calls, or impute a split to
        // a total-only receipt. Long-context price tiers apply per request.
        let auth = r.authentication.as_deref();
        let has_split =
            !r.unknown_usage && (r.total_tokens == 0 || r.input_tokens > 0 || r.output_tokens > 0);
        let mk = serde_json::to_string(&(model, provider, auth, has_split))
            .expect("scalar model identity");
        let cost = if has_split && auth != Some("subscription") {
            flint_kernel::pricing::compute_cost_usd(
                model,
                None,
                &flint_kernel::pricing::TurnUsage {
                    input_tokens: r.input_tokens,
                    output_tokens: r.output_tokens,
                    cached_tokens: r.cached_tokens,
                    cache_write_tokens: r.cache_write_tokens,
                    ..Default::default()
                },
            )
        } else {
            None
        };
        let add_model = |models: &mut Groups| {
            add(models, &mk, model, provider, status, auth, r);
            if let (Some(cost), Some(entry)) = (cost, models.get_mut(&mk)) {
                *entry.reference_cost_usd.get_or_insert(0.) += cost;
            }
        };
        if let Some((k, name)) = ch {
            add(&mut by_channel, &k, name, provider, status, None, r);
            if let Some(p) = &r.protocol {
                protocols.entry(k.clone()).or_insert_with(|| p.clone());
            }
            add_model(channel_models.entry(k.clone()).or_default());
            if let Some(id) = owner {
                add_model(routes.entry((id.into(), k)).or_default());
            }
        } else {
            add_model(&mut unrouted_models);
        }
        let local = r.timestamp.with_timezone(&tz);
        let hour = local.hour();
        hour_of_day[hour as usize] = hour_of_day[hour as usize].saturating_add(r.total_tokens);
        let is_hour = granularity == UsageGranularity::Hour;
        let wall = local
            .date_naive()
            .and_hms_opt(if is_hour { hour } else { 0 }, 0, 0)
            .ok_or("Invalid local hour")?;
        buckets
            .entry(local_start(tz, wall, is_hour.then_some(r.timestamp))?)
            .or_default()
            .add(r);
    }

    let trend = buckets
        .into_iter()
        .rev()
        .take(if granularity == UsageGranularity::Day {
            3660
        } else {
            8784
        })
        .map(|(bucket, c)| UsageTrendPoint {
            bucket,
            input_tokens: c.input_tokens,
            output_tokens: c.output_tokens,
            total_tokens: c.tokens,
            cache_read_tokens: c.cached_tokens,
            cache_write_tokens: c.cache_write_tokens,
            cache_reported_input_tokens: c.cache_reported_input_tokens,
            cache_comparable_read_tokens: c.cache_comparable_read_tokens,
            cache_comparable_input_tokens: c.cache_comparable_input_tokens,
            cache_comparable_raw_input_tokens: c.cache_comparable_raw_input_tokens,
            cache_uncomparable_requests: c.cache_uncomparable_requests,
            cache_hit_rate: c.rate(),
        })
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    for (key, entry) in &mut by_assistant {
        entry.sessions = Some(owner_sessions.get(key.as_str()).map_or(0, HashSet::len));
    }
    Ok(UsageStatistics {
        total_requests: total.requests,
        total_tokens: total.tokens,
        total_input_tokens: total.input_tokens,
        total_output_tokens: total.output_tokens,
        total_cached_tokens: total.cached_tokens,
        total_cache_write_tokens: total.cache_write_tokens,
        total_cache_reported_input_tokens: total.cache_reported_input_tokens,
        total_cache_comparable_read_tokens: total.cache_comparable_read_tokens,
        total_cache_comparable_input_tokens: total.cache_comparable_input_tokens,
        total_cache_comparable_raw_input_tokens: total.cache_comparable_raw_input_tokens,
        total_cache_uncomparable_requests: total.cache_uncomparable_requests,
        unrouted_models: ranked(unrouted_models),
        main_tokens: main,
        fresh_input_tokens,
        total_sessions: sessions.len(),
        cache_hit_rate: total.rate(),
        hour_of_day,
        by_model: ranked(by_model),
        by_group: ranked(by_group),
        by_endpoint: ranked(by_endpoint),
        by_assistant: ranked(by_assistant),
        by_channel: ranked(by_channel)
            .into_iter()
            .map(|entry| UsageChannel {
                models: ranked(channel_models.remove(&entry.key).unwrap_or_default()),
                protocol: protocols.remove(&entry.key),
                entry,
            })
            .collect(),
        by_assistant_channel: routes
            .into_iter()
            .flat_map(|((assistant_key, channel_key), models)| {
                ranked(models).into_iter().map(move |model| UsageRoute {
                    assistant_key: assistant_key.clone(),
                    channel_key: channel_key.clone(),
                    model,
                })
            })
            .collect(),
        trend,
        granularity,
        failed_requests: failed,
        unknown_usage_requests,
        recent_attempts: vec![],
        attempts_truncated: false,
        by_account: vec![],
    })
}

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use openbitfun_services_core::process_manager::create_tokio_command;
use serde::{Deserialize, Serialize};
use tokio::fs;
use tokio::sync::Mutex;
use tokio::time;

use super::presence::{
    file_identity, file_token, google_login, Presence, APP_DATA, FORCE_FILE_STORE, TOKEN_FILE,
};
use super::{AntigravityAuth, Credential, ADC_ID, NATIVE_ID};
use crate::client::config::AcpClientConfig;
use crate::client::requirements::apply_command_environment;

const USAGE_CACHE_TTL: Duration = Duration::from_secs(5 * 60);
const USAGE_ERROR_CACHE_TTL: Duration = Duration::from_secs(30);
const USAGE_PROBE_TIMEOUT: Duration = Duration::from_secs(30);
const AGY_ACP_FORCE_FILE_STORAGE: &str = "AGY_ACP_FORCE_FILE_STORAGE";
const AGY_CLI_DISABLE_AUTO_UPDATE: &str = "AGY_CLI_DISABLE_AUTO_UPDATE";

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityUsageBucket {
    pub id: String,
    pub name: String,
    pub window: String,
    pub remaining_percent: f64,
    pub used_percent: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_duration_mins: Option<u64>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityUsageGroup {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub buckets: Vec<AntigravityUsageBucket>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityUsageSnapshot {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_email: Option<String>,
    pub groups: Vec<AntigravityUsageGroup>,
    pub checked_at: String,
    pub cached: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Default)]
pub(super) struct UsageCache {
    entries: Mutex<HashMap<String, (Instant, Duration, AntigravityUsageSnapshot)>>,
    probe_lock: Mutex<()>,
}

impl UsageCache {
    async fn get(&self, key: &str) -> Option<AntigravityUsageSnapshot> {
        let entries = self.entries.lock().await;
        let (stored_at, ttl, snapshot) = entries.get(key)?;
        if stored_at.elapsed() < *ttl {
            let mut hit = snapshot.clone();
            hit.cached = true;
            return Some(hit);
        }
        None
    }

    async fn put(&self, key: String, ttl: Duration, snapshot: AntigravityUsageSnapshot) {
        let mut entries = self.entries.lock().await;
        entries.insert(key, (Instant::now(), ttl, snapshot));
    }

    pub(super) async fn clear(&self) {
        self.entries.lock().await.clear();
    }
}

#[derive(Deserialize)]
struct RawUsageOutput {
    #[serde(default)]
    status: String,
    command: Option<RawUsageCommand>,
}

#[derive(Deserialize)]
struct RawUsageCommand {
    #[serde(default)]
    name: String,
    data: Option<RawUsageData>,
}

#[derive(Deserialize)]
struct RawUsageData {
    #[serde(default)]
    groups: Vec<RawUsageGroup>,
}

#[derive(Deserialize)]
struct RawUsageGroup {
    name: Option<String>,
    description: Option<String>,
    #[serde(default)]
    buckets: Vec<RawUsageBucket>,
}

#[derive(Deserialize)]
struct RawUsageBucket {
    #[serde(default)]
    id: String,
    name: Option<String>,
    window: Option<String>,
    remaining_fraction: Option<f64>,
    reset_time: Option<String>,
}

fn clamp_percent(value: f64) -> f64 {
    if !value.is_finite() {
        return 0.0;
    }
    (value.clamp(0.0, 100.0) * 10.0).round() / 10.0
}

fn normalize_reset_time(raw: Option<&str>) -> Option<String> {
    let text = raw?.trim();
    if text.is_empty() {
        return None;
    }
    let parsed = DateTime::parse_from_rfc3339(text).ok()?;
    if parsed.timestamp() <= 0 {
        return None;
    }
    Some(parsed.with_timezone(&Utc).to_rfc3339())
}

fn window_sort_rank(window: &str) -> u8 {
    match window {
        "5h" => 0,
        "weekly" => 1,
        _ => 2,
    }
}

fn window_duration_mins(window: &str) -> Option<u64> {
    match window {
        "5h" => Some(5 * 60),
        "weekly" => Some(7 * 24 * 60),
        _ => None,
    }
}

pub(super) fn parse_usage_json(
    stdout: &str,
    account_id: Option<String>,
    account_email: Option<String>,
    checked_at: String,
) -> AntigravityUsageSnapshot {
    let parsed: RawUsageOutput = match serde_json::from_str(stdout.trim()) {
        Ok(value) => value,
        Err(_) => {
            return AntigravityUsageSnapshot {
                status: "unavailable".into(),
                account_id,
                account_email,
                groups: Vec::new(),
                checked_at,
                cached: false,
                message: Some("无法解析 agy usage 返回结果，请重试。".into()),
            };
        }
    };

    let Some(command) = parsed.command else {
        return AntigravityUsageSnapshot {
            status: "unavailable".into(),
            account_id,
            account_email,
            groups: Vec::new(),
            checked_at,
            cached: false,
            message: Some("Antigravity 未返回配额数据。".into()),
        };
    };

    if parsed.status != "SUCCESS" || command.name != "usage" {
        return AntigravityUsageSnapshot {
            status: "unavailable".into(),
            account_id,
            account_email,
            groups: Vec::new(),
            checked_at,
            cached: false,
            message: Some("Antigravity 配额查询未成功。".into()),
        };
    }

    let mut groups = Vec::new();
    for raw_group in command.data.map(|d| d.groups).unwrap_or_default() {
        let mut buckets = Vec::new();
        for raw_bucket in raw_group.buckets {
            let Some(fraction) = raw_bucket.remaining_fraction.filter(|v| v.is_finite()) else {
                continue;
            };
            let window = raw_bucket
                .window
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .unwrap_or("other")
                .to_lowercase();
            let remaining_percent = clamp_percent(fraction * 100.0);
            let used_percent = clamp_percent((1.0 - fraction) * 100.0);
            let name = raw_bucket
                .name
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .unwrap_or(match window.as_str() {
                    "5h" => "5-hour",
                    "weekly" => "Weekly",
                    _ => "Quota",
                })
                .to_string();
            buckets.push(AntigravityUsageBucket {
                id: if raw_bucket.id.trim().is_empty() {
                    format!("{}-{}", raw_group.name.as_deref().unwrap_or("agy"), window)
                } else {
                    raw_bucket.id.trim().to_string()
                },
                name,
                window_duration_mins: window_duration_mins(&window),
                window,
                remaining_percent,
                used_percent,
                resets_at: normalize_reset_time(raw_bucket.reset_time.as_deref()),
            });
        }
        if buckets.is_empty() {
            continue;
        }
        buckets.sort_by_key(|b| window_sort_rank(&b.window));
        groups.push(AntigravityUsageGroup {
            name: raw_group
                .name
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .unwrap_or("Antigravity")
                .to_string(),
            description: raw_group
                .description
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(ToOwned::to_owned),
            buckets,
        });
    }

    if groups.is_empty() {
        return AntigravityUsageSnapshot {
            status: "unavailable".into(),
            account_id,
            account_email,
            groups: Vec::new(),
            checked_at,
            cached: false,
            message: Some("Antigravity 未返回可用的 5h / 7d 配额项。".into()),
        };
    }

    AntigravityUsageSnapshot {
        status: "ok".into(),
        account_id,
        account_email,
        groups,
        checked_at,
        cached: false,
        message: None,
    }
}

enum ProbeTarget {
    Isolated {
        account_id: String,
        email: Option<String>,
        token_path: PathBuf,
    },
    Native {
        account_id: String,
        email: Option<String>,
        token_path: Option<PathBuf>,
    },
    Rejected {
        status: &'static str,
        account_id: Option<String>,
        email: Option<String>,
        message: String,
    },
}

fn sanitize_dir_segment(value: &str) -> String {
    let cleaned: String = value
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "default".into()
    } else {
        cleaned
    }
}

impl AntigravityAuth {
    pub async fn usage(
        &self,
        config: &AcpClientConfig,
        account_id: Option<&str>,
        force: bool,
    ) -> AntigravityUsageSnapshot {
        let resolved_id = match account_id
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(ToOwned::to_owned)
        {
            Some(id) => id,
            None => self
                .active_account_id(config)
                .await
                .unwrap_or_else(|_| NATIVE_ID.to_owned()),
        };

        if !force {
            if let Some(hit) = self.usage_cache.get(&resolved_id).await {
                return hit;
            }
        }

        let _probe_guard = self.usage_cache.probe_lock.lock().await;
        if !force {
            if let Some(hit) = self.usage_cache.get(&resolved_id).await {
                return hit;
            }
        }

        let checked_at = Utc::now().to_rfc3339();
        let Some(agy_path) = Self::locate(config) else {
            return AntigravityUsageSnapshot {
                status: "cli_missing".into(),
                account_id: Some(resolved_id),
                account_email: None,
                groups: Vec::new(),
                checked_at,
                cached: false,
                message: Some("未找到 Antigravity CLI (agy)。".into()),
            };
        };

        let target = self.resolve_usage_target(config, &resolved_id).await;
        let snapshot = match target {
            ProbeTarget::Rejected {
                status,
                account_id,
                email,
                message,
            } => AntigravityUsageSnapshot {
                status: status.into(),
                account_id,
                account_email: email,
                groups: Vec::new(),
                checked_at,
                cached: false,
                message: Some(message),
            },
            ProbeTarget::Isolated {
                account_id,
                email,
                token_path,
            } => {
                self.run_usage_probe(
                    &agy_path,
                    config,
                    account_id,
                    email,
                    Some(&token_path),
                    true,
                    checked_at,
                )
                .await
            }
            ProbeTarget::Native {
                account_id,
                email,
                token_path,
            } => {
                self.run_usage_probe(
                    &agy_path,
                    config,
                    account_id,
                    email,
                    token_path.as_deref(),
                    false,
                    checked_at,
                )
                .await
            }
        };

        let ttl = if snapshot.status == "ok" {
            USAGE_CACHE_TTL
        } else {
            USAGE_ERROR_CACHE_TTL
        };
        self.usage_cache
            .put(resolved_id, ttl, snapshot.clone())
            .await;
        snapshot
    }

    async fn resolve_usage_target(
        &self,
        config: &AcpClientConfig,
        account_id: &str,
    ) -> ProbeTarget {
        if account_id == ADC_ID {
            return ProbeTarget::Rejected {
                status: "unsupported",
                account_id: Some(ADC_ID.into()),
                email: None,
                message: "Vertex / ADC 账号无 5h / 7d 订阅配额。".into(),
            };
        }

        if account_id == NATIVE_ID {
            let native = config
                .gemini_dir
                .as_deref()
                .map(Path::new)
                .or(self.native_dir.as_deref());
            let (presence, identity) = google_login(native, &config.env, false, true).await;
            if presence != Presence::Present {
                return ProbeTarget::Rejected {
                    status: "signed_out",
                    account_id: Some(NATIVE_ID.into()),
                    email: identity.email,
                    message: "请先登录 Google Antigravity 账号以查看配额。".into(),
                };
            }
            let explicit_token = config
                .gemini_dir
                .as_deref()
                .map(Path::new)
                .map(|dir| dir.join(APP_DATA).join(TOKEN_FILE))
                .filter(|path| path.is_file());
            return ProbeTarget::Native {
                account_id: NATIVE_ID.into(),
                email: identity.email,
                token_path: explicit_token,
            };
        }

        let Ok(registry) = self.read_registry().await else {
            return ProbeTarget::Rejected {
                status: "unavailable",
                account_id: Some(account_id.into()),
                email: None,
                message: "无法读取 Antigravity 账号注册表。".into(),
            };
        };

        let Some(account) = registry.find(account_id) else {
            return ProbeTarget::Rejected {
                status: "signed_out",
                account_id: Some(account_id.into()),
                email: None,
                message: "当前 Antigravity 账号未找到，请重新登录。".into(),
            };
        };

        if !matches!(account.credential, Credential::GoogleOauth) {
            return ProbeTarget::Rejected {
                status: "unsupported",
                account_id: Some(account_id.into()),
                email: account.identity.email.clone(),
                message: "API Key 账号无 5h / 7d 订阅配额。".into(),
            };
        }

        let Ok(home) = self.verify_home(config, &account.gemini_dir).await else {
            return ProbeTarget::Rejected {
                status: "unavailable",
                account_id: Some(account_id.into()),
                email: account.identity.email.clone(),
                message: "Antigravity 账号目录校验失败。".into(),
            };
        };

        if file_token(&home).await != Presence::Present {
            return ProbeTarget::Rejected {
                status: "signed_out",
                account_id: Some(account_id.into()),
                email: account.identity.email.clone(),
                message: "该账号尚未登录或凭据已失效，请重新登录。".into(),
            };
        }

        let email = if account.identity.email.is_some() {
            account.identity.email.clone()
        } else {
            file_identity(&home).await.email
        };

        ProbeTarget::Isolated {
            account_id: account_id.into(),
            email,
            token_path: home.join(APP_DATA).join(TOKEN_FILE),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_usage_probe(
        &self,
        agy_path: &Path,
        config: &AcpClientConfig,
        account_id: String,
        account_email: Option<String>,
        token_path: Option<&Path>,
        isolated: bool,
        checked_at: String,
    ) -> AntigravityUsageSnapshot {
        let mut command = create_tokio_command(agy_path);
        command
            .args(["usage", "--json"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        apply_command_environment(&mut command, Some(&config.env));
        command.env(AGY_CLI_DISABLE_AUTO_UPDATE, "true");

        if let Some(src_token) = token_path {
            let usage_home = self
                .root
                .join("usage-homes")
                .join(sanitize_dir_segment(&account_id));
            let dst_token = usage_home.join(".gemini").join(APP_DATA).join(TOKEN_FILE);
            if let Some(parent) = dst_token.parent() {
                if fs::create_dir_all(parent).await.is_err() {
                    return AntigravityUsageSnapshot {
                        status: "unavailable".into(),
                        account_id: Some(account_id),
                        account_email,
                        groups: Vec::new(),
                        checked_at,
                        cached: false,
                        message: Some("无法准备 Antigravity 配额隔离目录。".into()),
                    };
                }
            }
            if fs::copy(src_token, &dst_token).await.is_err() {
                return AntigravityUsageSnapshot {
                    status: "unavailable".into(),
                    account_id: Some(account_id),
                    account_email,
                    groups: Vec::new(),
                    checked_at,
                    cached: false,
                    message: Some("无法读取当前账号的 OAuth 凭据文件。".into()),
                };
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&dst_token, std::fs::Permissions::from_mode(0o600))
                    .await;
            }
            // `agy usage` reads `$HOME/.gemini/antigravity-cli/antigravity-oauth-token`
            // and ignores GEMINI_HOME, so isolate HOME/USERPROFILE and force file storage.
            command
                .current_dir(&usage_home)
                .env_remove("GEMINI_HOME")
                .env("HOME", &usage_home)
                .env("USERPROFILE", &usage_home)
                .env(AGY_ACP_FORCE_FILE_STORAGE, "1")
                .env(FORCE_FILE_STORE, "1");
            let ssh_conn = config
                .env
                .get("SSH_CONNECTION")
                .cloned()
                .or_else(|| std::env::var("SSH_CONNECTION").ok())
                .filter(|v| !v.trim().is_empty())
                .unwrap_or_else(|| "127.0.0.1 0 127.0.0.1 0".into());
            command.env("SSH_CONNECTION", ssh_conn);
        } else if isolated {
            return AntigravityUsageSnapshot {
                status: "signed_out".into(),
                account_id: Some(account_id),
                account_email,
                groups: Vec::new(),
                checked_at,
                cached: false,
                message: Some("未找到隔离账号凭据文件。".into()),
            };
        }

        let output = match time::timeout(USAGE_PROBE_TIMEOUT, command.output()).await {
            Ok(Ok(output)) => output,
            Ok(Err(_)) => {
                return AntigravityUsageSnapshot {
                    status: "unavailable".into(),
                    account_id: Some(account_id),
                    account_email,
                    groups: Vec::new(),
                    checked_at,
                    cached: false,
                    message: Some("启动 agy usage 失败，请检查 Antigravity CLI。".into()),
                };
            }
            Err(_) => {
                return AntigravityUsageSnapshot {
                    status: "unavailable".into(),
                    account_id: Some(account_id),
                    account_email,
                    groups: Vec::new(),
                    checked_at,
                    cached: false,
                    message: Some("读取 Antigravity 配额超时，点击刷新重试。".into()),
                };
            }
        };

        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        if output.status.success() {
            return parse_usage_json(&stdout, Some(account_id), account_email, checked_at);
        }

        let stderr_lower = stderr.to_lowercase();
        if stderr_lower.contains("please sign in") || stderr_lower.contains("not signed in") {
            return AntigravityUsageSnapshot {
                status: "signed_out".into(),
                account_id: Some(account_id),
                account_email,
                groups: Vec::new(),
                checked_at,
                cached: false,
                message: Some("请先登录 Google Antigravity 账号以查看配额。".into()),
            };
        }
        if stderr_lower.contains("unexpected argument")
            || stderr_lower.contains("unknown command")
            || stderr_lower.contains("unrecognized")
        {
            return AntigravityUsageSnapshot {
                status: "update_required".into(),
                account_id: Some(account_id),
                account_email,
                groups: Vec::new(),
                checked_at,
                cached: false,
                message: Some("请将 agy 升级至 1.5.22 或更高版本以查看 5h / 7d 配额。".into()),
            };
        }

        AntigravityUsageSnapshot {
            status: "unavailable".into(),
            account_id: Some(account_id),
            account_email,
            groups: Vec::new(),
            checked_at,
            cached: false,
            message: Some("读取 Antigravity 配额失败，点击刷新重试。".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_real_agy_usage_json_with_sorted_windows_and_epoch_suppression() {
        let payload = r#"{
          "status": "SUCCESS",
          "command": {
            "name": "usage",
            "data": {
              "groups": [
                {
                  "name": "Gemini Models",
                  "description": "Models within this group: Gemini 4 Neon, Gemini 4 Carbon",
                  "buckets": [
                    {
                      "id": "gemini-weekly",
                      "name": "Weekly Limit Remaining",
                      "window": "weekly",
                      "remaining_fraction": 0.2728699,
                      "reset_time": "2026-12-09T00:09:17Z"
                    },
                    {
                      "id": "gemini-5h",
                      "name": "Five Hour Limit Remaining",
                      "window": "5h",
                      "remaining_fraction": 0.3983567,
                      "reset_time": "2026-12-04T04:43:35Z"
                    }
                  ]
                },
                {
                  "name": "Claude and GPT models",
                  "buckets": [
                    {
                      "id": "3p-weekly",
                      "name": "Weekly Limit Remaining",
                      "window": "weekly",
                      "remaining_fraction": 0.6005337,
                      "reset_time": "2026-12-09T01:48:37Z"
                    },
                    {
                      "id": "3p-5h",
                      "name": "Five Hour Limit Remaining",
                      "window": "5h",
                      "remaining_fraction": 1,
                      "reset_time": "1970-01-01T00:00:00Z"
                    }
                  ]
                }
              ]
            }
          }
        }"#;

        let snapshot = parse_usage_json(
            payload,
            Some("acct-1".into()),
            Some("user@example.com".into()),
            "2026-12-04T01:38:00Z".into(),
        );
        assert_eq!(snapshot.status, "ok");
        assert_eq!(snapshot.groups.len(), 2);

        let gemini = &snapshot.groups[0];
        assert_eq!(gemini.name, "Gemini Models");
        assert_eq!(gemini.buckets.len(), 2);
        // 5h must be sorted before weekly
        assert_eq!(gemini.buckets[0].window, "5h");
        assert_eq!(gemini.buckets[0].remaining_percent, 39.8);
        assert_eq!(gemini.buckets[0].used_percent, 60.2);
        assert_eq!(gemini.buckets[0].window_duration_mins, Some(300));
        assert!(gemini.buckets[0].resets_at.is_some());

        assert_eq!(gemini.buckets[1].window, "weekly");
        assert_eq!(gemini.buckets[1].remaining_percent, 27.3);
        assert_eq!(gemini.buckets[1].used_percent, 72.7);
        assert_eq!(gemini.buckets[1].window_duration_mins, Some(10080));

        let third_party = &snapshot.groups[1];
        assert_eq!(third_party.buckets[0].window, "5h");
        assert_eq!(third_party.buckets[0].remaining_percent, 100.0);
        // Untouched bucket with Unix epoch 0 has no reset timestamp
        assert_eq!(third_party.buckets[0].resets_at, None);
    }

    #[test]
    fn returns_unavailable_on_malformed_or_failed_payload() {
        let bad = parse_usage_json("not json", None, None, "2026-12-04T01:38:00Z".into());
        assert_eq!(bad.status, "unavailable");
        assert!(bad.groups.is_empty());

        let failed = parse_usage_json(
            r#"{"status":"ERROR","command":{"name":"usage","data":{"groups":[]}}}"#,
            None,
            None,
            "2026-12-04T01:38:00Z".into(),
        );
        assert_eq!(failed.status, "unavailable");
    }
}

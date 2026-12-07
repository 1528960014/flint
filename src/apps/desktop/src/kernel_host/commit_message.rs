//! `flint-kernel`-backed Git commit message generator (Phase 5B-2 replacement for the legacy
//! `openbitfun_core::function_agents::GitFunctionAgent` + `AIClientFactory` stack).
//!
//! Preserves 100% wire compatibility with the desktop Git UI (`CommitMessage`,
//! `CommitMessageOptions`, `ChangesSummary`, etc.) while running directly on `flint-kernel`'s
//! native 4-protocol provider engine with zero dependency on `openbitfun-ai-adapters` or
//! `function-agents`.

use std::collections::BTreeSet;
use std::fmt;
use std::path::Path;
use std::sync::Arc;

use flint_kernel::{
    AutoApprovePermissionPort, HostPorts, KernelConfig, KernelSession, KernelTurnOutcome,
    LocalWorkspacePort, ModelCatalogPort, NoopCheckpointPort, NoopEventSink,
};
use serde::{Deserialize, Serialize};
use tokio::process::Command;

use crate::kernel_host::model_catalog::DesktopModelCatalog;

const MAX_DIFF_CHARS: usize = 20_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum Language {
    Chinese,
    English,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitMessageOptions {
    #[serde(default = "default_commit_format")]
    pub format: CommitFormat,
    #[serde(default = "default_true")]
    pub include_files: bool,
    #[serde(default = "default_max_length")]
    pub max_title_length: usize,
    #[serde(default = "default_true")]
    pub include_body: bool,
    #[serde(default = "default_language")]
    pub language: Language,
}

fn default_commit_format() -> CommitFormat {
    CommitFormat::Conventional
}
fn default_true() -> bool {
    true
}
fn default_max_length() -> usize {
    72
}
fn default_language() -> Language {
    Language::Chinese
}

impl Default for CommitMessageOptions {
    fn default() -> Self {
        Self {
            format: CommitFormat::Conventional,
            include_files: true,
            max_title_length: 72,
            include_body: true,
            language: Language::Chinese,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum CommitFormat {
    Conventional,
    Angular,
    Simple,
    Custom,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitMessage {
    pub title: String,
    pub body: Option<String>,
    pub footer: Option<String>,
    pub full_message: String,
    pub commit_type: CommitType,
    pub scope: Option<String>,
    pub confidence: f32,
    pub changes_summary: ChangesSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub enum CommitType {
    Feat,
    Fix,
    Docs,
    Style,
    Refactor,
    Perf,
    Test,
    Chore,
    CI,
    Revert,
}

impl CommitType {
    fn from_str_loose(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "feat" | "feature" => Self::Feat,
            "fix" | "bugfix" => Self::Fix,
            "docs" | "doc" => Self::Docs,
            "style" => Self::Style,
            "refactor" => Self::Refactor,
            "perf" => Self::Perf,
            "test" | "tests" => Self::Test,
            "ci" => Self::CI,
            "revert" => Self::Revert,
            _ => Self::Chore,
        }
    }
}

impl fmt::Display for CommitType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let s = match self {
            Self::Feat => "feat",
            Self::Fix => "fix",
            Self::Docs => "docs",
            Self::Style => "style",
            Self::Refactor => "refactor",
            Self::Perf => "perf",
            Self::Test => "test",
            Self::Chore => "chore",
            Self::CI => "ci",
            Self::Revert => "revert",
        };
        f.write_str(s)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangesSummary {
    pub total_additions: u32,
    pub total_deletions: u32,
    pub files_changed: u32,
    pub file_changes: Vec<FileChange>,
    pub affected_modules: Vec<String>,
    pub change_patterns: Vec<ChangePattern>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    pub change_type: FileChangeType,
    pub additions: u32,
    pub deletions: u32,
    pub file_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum FileChangeType {
    Added,
    Modified,
    Deleted,
    Renamed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum ChangePattern {
    FeatureAddition,
    BugFix,
    Refactoring,
    ConfigChange,
    DependencyUpdate,
    DocumentationUpdate,
    TestUpdate,
    StyleChange,
}

#[derive(Debug, Deserialize)]
struct AiCommitJson {
    #[serde(default)]
    commit_type: String,
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    title: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    footer: Option<String>,
    #[serde(default)]
    confidence: Option<f32>,
}

async fn run_git(repo_path: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(repo_path);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let output = cmd
        .output()
        .await
        .map_err(|e| format!("Failed to invoke git: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("git {} failed with {}", args.join(" "), output.status)
        } else {
            stderr
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

async fn collect_git_snapshot(repo_path: &Path) -> Result<(ChangesSummary, String), String> {
    let staged_status = run_git(repo_path, &["diff", "--cached", "--name-status"]).await?;
    let use_staged = !staged_status.trim().is_empty();

    let (name_status, numstat, diff_text) = if use_staged {
        let numstat = run_git(repo_path, &["diff", "--cached", "--numstat"]).await?;
        let diff = run_git(repo_path, &["diff", "--cached", "--unified=2"]).await?;
        (staged_status, numstat, diff)
    } else {
        let ns = run_git(repo_path, &["diff", "--name-status"]).await?;
        let numstat = run_git(repo_path, &["diff", "--numstat"]).await?;
        let diff = run_git(repo_path, &["diff", "--unified=2"]).await?;
        let porcelain = run_git(repo_path, &["status", "--porcelain"]).await?;
        let mut combined_ns = ns;
        for line in porcelain.lines() {
            if let Some(rest) = line.strip_prefix("?? ") {
                combined_ns.push_str(&format!("A\t{}\n", rest.trim()));
            }
        }
        (combined_ns, numstat, diff)
    };

    let mut numstat_map = std::collections::HashMap::<String, (u32, u32)>::new();
    for line in numstat.lines() {
        let mut parts = line.splitn(3, '\t');
        let add = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
        let del = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
        if let Some(path) = parts.next() {
            numstat_map.insert(path.trim().to_string(), (add, del));
        }
    }

    let mut file_changes = Vec::new();
    let mut modules = BTreeSet::new();
    let mut patterns = Vec::new();
    let mut total_additions = 0u32;
    let mut total_deletions = 0u32;

    for line in name_status.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parts: Vec<&str> = trimmed.split('\t').collect();
        if parts.len() < 2 {
            continue;
        }
        let code = parts[0];
        let path = parts.last().copied().unwrap_or("").trim().to_string();
        if path.is_empty() {
            continue;
        }
        let change_type = if code.starts_with('A') {
            FileChangeType::Added
        } else if code.starts_with('D') {
            FileChangeType::Deleted
        } else if code.starts_with('R') {
            FileChangeType::Renamed
        } else {
            FileChangeType::Modified
        };
        let (additions, deletions) = numstat_map.get(&path).copied().unwrap_or((0, 0));
        total_additions = total_additions.saturating_add(additions);
        total_deletions = total_deletions.saturating_add(deletions);

        let file_type = Path::new(&path)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("file")
            .to_string();
        if let Some(first_seg) = path.split('/').next().filter(|s| !s.is_empty()) {
            modules.insert(first_seg.to_string());
        }
        if path.ends_with(".md") || path.starts_with("docs/") {
            if !patterns.contains(&ChangePattern::DocumentationUpdate) {
                patterns.push(ChangePattern::DocumentationUpdate);
            }
        } else if path.contains("test") || path.ends_with(".test.ts") || path.ends_with(".test.tsx")
        {
            if !patterns.contains(&ChangePattern::TestUpdate) {
                patterns.push(ChangePattern::TestUpdate);
            }
        } else if path.ends_with("Cargo.toml")
            || path.ends_with("Cargo.lock")
            || path.ends_with("package.json")
        {
            if !patterns.contains(&ChangePattern::DependencyUpdate) {
                patterns.push(ChangePattern::DependencyUpdate);
            }
        } else if path.ends_with(".css") || path.ends_with(".scss") {
            if !patterns.contains(&ChangePattern::StyleChange) {
                patterns.push(ChangePattern::StyleChange);
            }
        }
        file_changes.push(FileChange {
            path,
            change_type,
            additions,
            deletions,
            file_type,
        });
    }

    if file_changes.is_empty() {
        return Err("No staged or unstaged changes found in repository".to_string());
    }
    if patterns.is_empty() {
        patterns.push(ChangePattern::FeatureAddition);
    }

    let summary = ChangesSummary {
        total_additions,
        total_deletions,
        files_changed: file_changes.len() as u32,
        file_changes,
        affected_modules: modules.into_iter().collect(),
        change_patterns: patterns,
    };

    let truncated_diff = if diff_text.len() > MAX_DIFF_CHARS {
        let mut end = MAX_DIFF_CHARS;
        while !diff_text.is_char_boundary(end) && end > 0 {
            end -= 1;
        }
        format!(
            "{}\n... [diff truncated, {} total bytes]",
            &diff_text[..end],
            diff_text.len()
        )
    } else {
        diff_text
    };

    Ok((summary, truncated_diff))
}

fn format_full_message(
    format: &CommitFormat,
    commit_type: &CommitType,
    scope: Option<&str>,
    title: &str,
    body: Option<&str>,
    footer: Option<&str>,
    max_len: usize,
) -> (String, String) {
    let clean_title = title.trim().lines().next().unwrap_or("").trim();
    let header = match format {
        CommitFormat::Simple => clean_title.to_string(),
        _ => {
            let prefix = match scope.map(str::trim).filter(|s| !s.is_empty()) {
                Some(sc) => format!("{commit_type}({sc}): "),
                None => format!("{commit_type}: "),
            };
            if clean_title.starts_with(&format!("{commit_type}:"))
                || clean_title.starts_with(&format!("{commit_type}("))
            {
                clean_title.to_string()
            } else {
                format!("{prefix}{clean_title}")
            }
        }
    };
    let bounded_header: String = if max_len > 0 && header.chars().count() > max_len {
        header.chars().take(max_len).collect()
    } else {
        header
    };

    let mut full = bounded_header.clone();
    if let Some(b) = body.map(str::trim).filter(|s| !s.is_empty()) {
        full.push_str("\n\n");
        full.push_str(b);
    }
    if let Some(f) = footer.map(str::trim).filter(|s| !s.is_empty()) {
        full.push_str("\n\n");
        full.push_str(f);
    }
    (bounded_header, full)
}

fn heuristic_commit(summary: ChangesSummary, options: &CommitMessageOptions) -> CommitMessage {
    let commit_type = if summary
        .change_patterns
        .contains(&ChangePattern::DocumentationUpdate)
        && summary.change_patterns.len() == 1
    {
        CommitType::Docs
    } else if summary
        .change_patterns
        .contains(&ChangePattern::TestUpdate)
        && summary.change_patterns.len() == 1
    {
        CommitType::Test
    } else if summary
        .change_patterns
        .contains(&ChangePattern::DependencyUpdate)
        && summary.change_patterns.len() == 1
    {
        CommitType::Chore
    } else {
        CommitType::Feat
    };
    let scope = summary.affected_modules.first().cloned();
    let raw_title = match options.language {
        Language::Chinese => format!("更新 {} 个文件", summary.files_changed),
        Language::English => format!("update {} files", summary.files_changed),
    };
    let (title, full_message) = format_full_message(
        &options.format,
        &commit_type,
        scope.as_deref(),
        &raw_title,
        None,
        None,
        options.max_title_length,
    );
    CommitMessage {
        title,
        body: None,
        footer: None,
        full_message,
        commit_type,
        scope,
        confidence: 0.5,
        changes_summary: summary,
    }
}

fn extract_json_object(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .map(|s| s.trim().strip_suffix("```").unwrap_or(s).trim())
        .unwrap_or(trimmed);
    let start = stripped.find('{')?;
    let end = stripped.rfind('}')?;
    (end > start).then_some(&stripped[start..=end])
}

pub async fn generate_commit_message_with_kernel(
    repo_path: &Path,
    options: CommitMessageOptions,
    catalog: &DesktopModelCatalog,
) -> Result<CommitMessage, String> {
    let (summary, diff_text) = collect_git_snapshot(repo_path).await?;

    let resolved = match catalog.resolve_model("fast").await {
        Some(m) => Some(m),
        None => catalog.resolve_model("primary").await,
    };
    let Some(resolved) = resolved else {
        return Ok(heuristic_commit(summary, &options));
    };

    let mut cfg = KernelConfig::default();
    cfg.provider = resolved.provider;
    cfg.model = resolved.model_name;
    cfg.api_base = resolved.api_base;
    cfg.request_url = resolved.request_url;
    cfg.api_key = resolved.api_key;
    cfg.custom_headers = resolved.custom_headers;
    cfg.skip_ssl_verify = resolved.skip_ssl_verify;
    cfg.proxy_url = resolved.proxy_url;
    cfg.proxy_username = resolved.proxy_username;
    cfg.proxy_password = resolved.proxy_password;
    cfg.context_window = resolved.context_window;
    cfg.max_output_tokens = Some(1024);
    cfg.workdir = repo_path.to_path_buf();
    cfg.compaction.enabled = false;

    let ports = HostPorts {
        workspace: Arc::new(LocalWorkspacePort::new(repo_path)),
        permissions: Arc::new(AutoApprovePermissionPort),
        user_input: None,
        checkpoints: Arc::new(NoopCheckpointPort),
        events: Arc::new(NoopEventSink),
    };

    let system_prompt = "You are a concise Git commit message generator. Output ONLY a single valid JSON object with keys: commit_type (one of feat|fix|docs|style|refactor|perf|test|chore|ci|revert), scope (string or null), title (concise summary without prefix), body (string or null), footer (string or null), confidence (number 0.0-1.0). Do not wrap in commentary.";

    let mut session = KernelSession::open_ephemeral(
        format!("commit-msg-{}", uuid::Uuid::new_v4()),
        "commit-message",
        system_prompt,
        cfg,
        ports,
        Vec::new(),
    )
    .map_err(|e| format!("Failed to create kernel commit session: {e}"))?;

    let files_list = summary
        .file_changes
        .iter()
        .take(40)
        .map(|f| format!("- {:?} {} (+{}/-{})", f.change_type, f.path, f.additions, f.deletions))
        .collect::<Vec<_>>()
        .join("\n");
    let lang_hint = match options.language {
        Language::Chinese => "Chinese (简体中文)",
        Language::English => "English",
    };
    let user_prompt = format!(
        "Generate a commit message in {lang_hint}.\nFormat: {:?}\nMax title length: {}\nInclude body: {}\n\nChanged files ({}, +{} / -{}):\n{}\n\nDiff:\n{}",
        options.format,
        options.max_title_length,
        options.include_body,
        summary.files_changed,
        summary.total_additions,
        summary.total_deletions,
        files_list,
        diff_text
    );

    let outcome = session.submit_turn(user_prompt, Vec::new()).await;
    let raw_text = match outcome {
        KernelTurnOutcome::Completed(text) => text,
        _ => return Ok(heuristic_commit(summary, &options)),
    };

    let Some(json_slice) = extract_json_object(&raw_text) else {
        return Ok(heuristic_commit(summary, &options));
    };
    let Ok(parsed) = serde_json::from_str::<AiCommitJson>(json_slice) else {
        return Ok(heuristic_commit(summary, &options));
    };

    let commit_type = CommitType::from_str_loose(&parsed.commit_type);
    let body = if options.include_body {
        parsed
            .body
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    } else {
        None
    };
    let footer = parsed
        .footer
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let scope = parsed
        .scope
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let raw_title = if parsed.title.trim().is_empty() {
        match options.language {
            Language::Chinese => format!("更新 {} 个文件", summary.files_changed),
            Language::English => format!("update {} files", summary.files_changed),
        }
    } else {
        parsed.title
    };

    let (title, full_message) = format_full_message(
        &options.format,
        &commit_type,
        scope.as_deref(),
        &raw_title,
        body.as_deref(),
        footer.as_deref(),
        options.max_title_length,
    );

    Ok(CommitMessage {
        title,
        body,
        footer,
        full_message,
        commit_type,
        scope,
        confidence: parsed.confidence.unwrap_or(0.85).clamp(0.0, 1.0),
        changes_summary: summary,
    })
}

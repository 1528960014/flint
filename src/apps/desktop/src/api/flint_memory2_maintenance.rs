//! Background maintenance for Flint Memory 2.0:
//! 1. Cooldown session digest: after a conversation settles (default 3 minutes idle),
//!    extracts high-signal durable memories via a lightweight configured model and writes
//!    them into Memory 2.0 (`Assistant` / `Project` / `Global` scope) with deduplication
//!    and secret filtering.
//! 2. Periodic consolidation: every 6 hours, consolidates configured scopes that have
//!    Markdown memory files so duplicates are merged and git snapshots stay current.
//! 3. Empty session memory directory cleanup: prunes untouched `~/.flint/memory/sessions/*`
//!    directories that contain no Markdown files.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use openbitfun_core::flint_memory2::{
    text_similarity, MemoryDurability, MemoryEngine, MemoryListOptions, MemoryRememberRequest,
    MemoryScope,
};
use openbitfun_core::infrastructure::ai::AIClient;
use openbitfun_core::service::workspace::{WorkspaceInfo, WorkspaceKind};
use openbitfun_core::util::types::Message;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::api::AppState;

/// How long a session must remain idle after its last turn before auto-digest runs.
const SESSION_COOLDOWN_MS: u64 = 3 * 60 * 1_000;
/// Only consider sessions active within the last 7 days so ancient archives aren't re-scanned.
const MAX_SESSION_AGE_MS: u64 = 7 * 24 * 60 * 60 * 1_000;
/// Cap sessions digested per supervisor tick to keep background token usage tiny.
const MAX_SESSIONS_PER_TICK: usize = 2;
/// While user main sessions are still pending, delegated child sessions
/// (`flint-delegation-*` / `subagent-*`) consume at most one slot per tick so
/// a burst of delegated work cannot crowd out the user's own conversations.
const MAX_DELEGATED_SESSIONS_PER_TICK: usize = 1;
/// Maximum turns included in one digest prompt.
const MAX_TURNS_PER_DIGEST: usize = 6;
/// Maximum total characters fed to the digest model per session batch.
const MAX_TRANSCRIPT_CHARS: usize = 6_000;
/// Maximum durable entries persisted per session digest pass.
const MAX_MEMORIES_PER_DIGEST: usize = 3;
/// Similarity threshold against existing active entries in the target scope.
const DEDUP_SIMILARITY_THRESHOLD: f32 = 0.85;
/// Minimum interval between automatic consolidation sweeps (6 hours).
const CONSOLIDATION_INTERVAL_MS: u64 = 6 * 60 * 60 * 1_000;
/// Minimum age before an empty session memory directory is eligible for removal (10 minutes).
const EMPTY_SESSION_DIR_GRACE_SECS: u64 = 10 * 60;
/// Cooldown after a failed LLM attempt for a specific session (15 minutes).
const FAILURE_BACKOFF_MS: u64 = 15 * 60 * 1_000;

const STATE_FILE_NAME: &str = "auto-digest-state.json";

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MaintenanceState {
    #[serde(default)]
    sessions: HashMap<String, SessionDigestCursor>,
    #[serde(default)]
    last_consolidation_at_ms: Option<u64>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionDigestCursor {
    /// Highest completed turnIndex already digested (inclusive).
    last_digested_turn_index: Option<usize>,
    last_digested_at_ms: u64,
    #[serde(default)]
    last_failed_at_ms: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSessionMetadata {
    session_id: String,
    #[serde(default)]
    session_name: Option<String>,
    #[serde(default)]
    memory_mode: Option<String>,
    #[serde(default)]
    session_kind: Option<String>,
    #[serde(default)]
    last_active_at: Option<u64>,
    #[serde(default)]
    last_finished_at: Option<u64>,
    #[serde(default)]
    turn_count: usize,
    #[serde(default)]
    last_turn: Option<PersistedLastTurn>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedLastTurn {
    #[serde(default)]
    status: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedTurn {
    turn_index: usize,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    user_message: Option<PersistedUserMessage>,
    #[serde(default)]
    model_rounds: Vec<PersistedModelRound>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedUserMessage {
    #[serde(default)]
    content: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedModelRound {
    #[serde(default)]
    text_items: Vec<PersistedTextItem>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedTextItem {
    #[serde(default)]
    content: String,
}

#[derive(Debug, Deserialize)]
struct DigestModelPayload {
    #[serde(default)]
    memories: Vec<ExtractedMemoryCandidate>,
}

#[derive(Debug, Deserialize)]
struct ExtractedMemoryCandidate {
    text: String,
    #[serde(default)]
    durability: Option<String>,
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
}

#[derive(Debug, Clone)]
struct DigestCandidateSession {
    workspace_root: PathBuf,
    is_assistant: bool,
    assistant_id: Option<String>,
    session_id: String,
    session_name: Option<String>,
    session_dir: PathBuf,
    last_activity_ms: u64,
    after_turn_index: Option<usize>,
    delegated: bool,
}

/// Delegated child sessions are produced far more frequently than user main
/// sessions, so the stable allocator id prefixes and the optional
/// `sessionKind` label are the downgrade evidence.
fn is_delegated_session(session_id: &str, session_kind: Option<&str>) -> bool {
    let kind = session_kind.map(|s| s.trim().to_ascii_lowercase());
    matches!(
        kind.as_deref(),
        Some("delegation" | "delegated" | "delegationchild" | "delegation_child")
    ) || session_id.starts_with("flint-delegation-")
        || session_id.starts_with("subagent-")
}

/// Delegated sessions may use the full tick only when no user main session is
/// pending; otherwise they are limited to one slot.
fn delegated_slot_quota(user_pending: bool) -> usize {
    if user_pending {
        MAX_DELEGATED_SESSIONS_PER_TICK
    } else {
        MAX_SESSIONS_PER_TICK
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn maintenance_state_path() -> Option<PathBuf> {
    let pm = openbitfun_core::infrastructure::try_get_path_manager_arc().ok()?;
    Some(
        pm.product_home_dir()
            .join("memory")
            .join(".index")
            .join(STATE_FILE_NAME),
    )
}

fn load_maintenance_state(path: &Path) -> MaintenanceState {
    match std::fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
        Err(_) => MaintenanceState::default(),
    }
}

fn save_maintenance_state(path: &Path, state: &MaintenanceState) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(encoded) = serde_json::to_string_pretty(state) {
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, format!("{encoded}\n")).is_ok() {
            if std::fs::rename(&tmp, path).is_err() {
                let _ = std::fs::write(path, format!("{encoded}\n"));
                let _ = std::fs::remove_file(&tmp);
            }
        }
    }
}

async fn collect_local_workspaces(state: &AppState) -> Vec<WorkspaceInfo> {
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    let assistants = state.workspace_service.get_assistant_workspaces().await;
    let all = state.workspace_service.list_workspace_infos().await;
    for ws in assistants.into_iter().chain(all.into_iter()) {
        if ws.workspace_kind == WorkspaceKind::Remote {
            continue;
        }
        if !ws.root_path.exists() {
            continue;
        }
        let key = ws.root_path.to_string_lossy().to_ascii_lowercase();
        if seen.insert(key) {
            result.push(ws);
        }
    }
    result
}

fn is_memory_disabled(mode: Option<&str>) -> bool {
    matches!(
        mode.map(|s| s.trim().to_ascii_lowercase()).as_deref(),
        Some("disabled" | "off" | "none")
    )
}

fn scan_cooled_sessions(
    workspaces: &[WorkspaceInfo],
    state: &MaintenanceState,
    now_ms: u64,
) -> Vec<DigestCandidateSession> {
    let Ok(pm) = openbitfun_core::infrastructure::try_get_path_manager_arc() else {
        return Vec::new();
    };
    let mut candidates = Vec::new();
    for ws in workspaces {
        let sessions_dir = pm.project_sessions_dir(&ws.root_path);
        let Ok(entries) = std::fs::read_dir(&sessions_dir) else {
            continue;
        };
        let is_assistant = ws.workspace_kind == WorkspaceKind::Assistant
            || pm.is_local_assistant_workspace_path(&ws.root_path.to_string_lossy());
        for entry in entries.flatten() {
            let session_dir = entry.path();
            if !session_dir.is_dir() {
                continue;
            }
            let meta_path = session_dir.join("metadata.json");
            let Ok(raw) = std::fs::read_to_string(&meta_path) else {
                continue;
            };
            let Ok(meta) = serde_json::from_str::<PersistedSessionMetadata>(&raw) else {
                continue;
            };
            if meta.turn_count == 0 || is_memory_disabled(meta.memory_mode.as_deref()) {
                continue;
            }
            if meta
                .last_turn
                .as_ref()
                .and_then(|t| t.status.as_deref())
                .is_some_and(|s| s.eq_ignore_ascii_case("inprogress"))
            {
                continue;
            }
            let last_activity_ms = meta
                .last_finished_at
                .unwrap_or(0)
                .max(meta.last_active_at.unwrap_or(0));
            if last_activity_ms == 0 || now_ms < last_activity_ms {
                continue;
            }
            let idle_ms = now_ms - last_activity_ms;
            if idle_ms < SESSION_COOLDOWN_MS || idle_ms > MAX_SESSION_AGE_MS {
                continue;
            }
            let cursor = state.sessions.get(&meta.session_id);
            if let Some(failed_at) = cursor.and_then(|c| c.last_failed_at_ms) {
                if now_ms.saturating_sub(failed_at) < FAILURE_BACKOFF_MS {
                    continue;
                }
            }
            let after_turn_index = cursor.and_then(|c| c.last_digested_turn_index);
            if let Some(done_idx) = after_turn_index {
                if meta.turn_count <= done_idx + 1 {
                    continue;
                }
            }
            candidates.push(DigestCandidateSession {
                workspace_root: ws.root_path.clone(),
                is_assistant,
                assistant_id: ws.assistant_id.clone(),
                delegated: is_delegated_session(
                    &meta.session_id,
                    meta.session_kind.as_deref(),
                ),
                session_id: meta.session_id,
                session_name: meta.session_name,
                session_dir,
                last_activity_ms,
                after_turn_index,
            });
        }
    }
    // User main sessions strictly outrank delegated child sessions; within a
    // class the most recently cooled session still leads.
    order_digest_candidates(&mut candidates);
    candidates
}

/// User main sessions strictly outrank delegated child sessions; within a
/// class the most recently cooled session still leads.
fn order_digest_candidates(candidates: &mut [DigestCandidateSession]) {
    candidates.sort_by(|a, b| {
        a.delegated
            .cmp(&b.delegated)
            .then_with(|| b.last_activity_ms.cmp(&a.last_activity_ms))
    });
}

fn strip_flint_session_context(input: &str) -> String {
    const START: &str = "<flint_session_context>";
    const END: &str = "</flint_session_context>";
    let mut text = input.to_string();
    while let (Some(s), Some(e)) = (text.find(START), text.find(END)) {
        if e + END.len() > s {
            text.replace_range(s..e + END.len(), "");
        } else {
            break;
        }
    }
    text.trim().to_string()
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let prefix: String = trimmed.chars().take(max_chars).collect();
    format!("{prefix}…")
}

fn load_new_completed_turns(
    session_dir: &Path,
    after_turn_index: Option<usize>,
) -> Option<(usize, String)> {
    let turns_dir = session_dir.join("turns");
    let entries = std::fs::read_dir(&turns_dir).ok()?;
    let mut turns: Vec<PersistedTurn> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(turn) = serde_json::from_str::<PersistedTurn>(&raw) else {
            continue;
        };
        let is_completed = turn
            .status
            .as_deref()
            .is_some_and(|s| s.eq_ignore_ascii_case("completed"));
        if !is_completed {
            continue;
        }
        if let Some(done_idx) = after_turn_index {
            if turn.turn_index <= done_idx {
                continue;
            }
        }
        turns.push(turn);
    }
    if turns.is_empty() {
        return None;
    }
    turns.sort_by_key(|t| t.turn_index);
    let max_turn_index = turns.last()?.turn_index;
    if turns.len() > MAX_TURNS_PER_DIGEST {
        turns = turns.split_off(turns.len() - MAX_TURNS_PER_DIGEST);
    }

    let mut transcript = String::new();
    for turn in turns {
        let user_raw = turn
            .user_message
            .as_ref()
            .map(|m| m.content.as_str())
            .unwrap_or("");
        let user_clean = truncate_chars(&strip_flint_session_context(user_raw), 700);
        let assistant_text = turn
            .model_rounds
            .iter()
            .flat_map(|r| r.text_items.iter())
            .map(|t| t.content.trim())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        let assistant_clean = truncate_chars(&assistant_text, 900);
        if user_clean.is_empty() && assistant_clean.is_empty() {
            continue;
        }
        transcript.push_str(&format!(
            "[Turn {}]\nUser: {}\nAssistant: {}\n\n",
            turn.turn_index, user_clean, assistant_clean
        ));
        if transcript.chars().count() >= MAX_TRANSCRIPT_CHARS {
            transcript = truncate_chars(&transcript, MAX_TRANSCRIPT_CHARS);
            break;
        }
    }
    if transcript.trim().is_empty() {
        return None;
    }
    Some((max_turn_index, transcript))
}

async fn resolve_lightweight_ai_client(state: &AppState) -> Option<Arc<AIClient>> {
    for selector in ["fast", "economy", "primary"] {
        if let Ok(client) = state.ai_client_factory.get_client_resolved(selector).await {
            return Some(client);
        }
    }
    None
}

fn contains_secret_like_pattern(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    if lower.contains("eyjhbgci")
        || lower.contains("sk-")
        || lower.contains("ghp_")
        || lower.contains("bearer ")
        || lower.contains("-----begin ")
        || lower.contains("api_key=")
        || lower.contains("apikey=")
        || lower.contains("password=")
        || lower.contains("secret_key")
    {
        return true;
    }
    false
}

fn extract_json_object(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    let start = trimmed.find('{')?;
    let end = trimmed.rfind('}')?;
    (end >= start).then_some(&trimmed[start..=end])
}

fn parse_digest_candidates(raw: &str) -> Option<Vec<ExtractedMemoryCandidate>> {
    let json_slice = extract_json_object(raw)?;
    let parsed: DigestModelPayload = serde_json::from_str(json_slice).ok()?;
    Some(parsed.memories)
}

async fn run_digest_llm(
    client: &AIClient,
    candidate: &DigestCandidateSession,
    transcript: &str,
) -> Result<Vec<ExtractedMemoryCandidate>, String> {
    let default_scope = if candidate.is_assistant {
        "assistant"
    } else {
        "project"
    };
    let system_prompt = format!(
        "You are Flint's background memory distiller. Review the completed conversation turns below and extract ONLY durable, high-signal facts worth remembering in future sessions.\n\
         \n\
         Extract ONLY:\n\
         - User preferences, working conventions, naming/UI rules, or recurring workflows\n\
         - Confirmed architecture/design decisions, environment paths, or infrastructure facts\n\
         - Key project progress milestones or verified root-cause conclusions\n\
         \n\
         NEVER extract:\n\
         - Casual greetings, ephemeral questions, intermediate debugging noise, or tool logs\n\
         - API keys, JWTs, passwords, tokens, cookies, or any credentials\n\
         - Speculation or unverified guesses\n\
         \n\
         If nothing meets the bar, return {{\"memories\":[]}}.\n\
         Return STRICT JSON only (no markdown fences, no commentary) with at most {MAX_MEMORIES_PER_DIGEST} items:\n\
         {{\"memories\":[{{\"text\":\"concise 1-2 sentence fact in the user's language\",\"durability\":\"evergreen|episodic\",\"scope\":\"{default_scope}|global\",\"tags\":[\"tag1\",\"tag2\"]}}]}}"
    );
    let session_title = candidate
        .session_name
        .as_deref()
        .unwrap_or(&candidate.session_id);
    let user_prompt = format!(
        "Session: {session_title}\nWorkspace: {}\n\nConversation excerpt:\n{transcript}",
        candidate.workspace_root.display()
    );

    let messages = vec![
        Message {
            role: "system".to_string(),
            content: Some(system_prompt),
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: None,
            tool_call_id: None,
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: None,
        },
        Message {
            role: "user".to_string(),
            content: Some(user_prompt),
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: None,
            tool_call_id: None,
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: None,
        },
    ];

    let response = client
        .send_message(messages, None)
        .await
        .map_err(|e| format!("LLM call failed: {e}"))?;
    parse_digest_candidates(&response.text)
        .ok_or_else(|| "LLM did not return valid JSON digest payload".to_string())
}

/// Runs one cooldown auto-digest sweep across recently settled local sessions.
/// Returns the number of new Memory 2.0 entries written.
pub(crate) async fn run_cooldown_memory_digest(app: &AppHandle) -> usize {
    let Some(state_path) = maintenance_state_path() else {
        return 0;
    };
    let app_state: tauri::State<'_, AppState> = app.state();
    let workspaces = collect_local_workspaces(app_state.inner()).await;
    if workspaces.is_empty() {
        return 0;
    }

    let now_ms = now_epoch_ms();
    let mut mstate = load_maintenance_state(&state_path);
    let candidates = scan_cooled_sessions(&workspaces, &mstate, now_ms);
    if candidates.is_empty() {
        return 0;
    }

    let Some(ai_client) = resolve_lightweight_ai_client(app_state.inner()).await else {
        log::debug!("memory_maintenance: no configured LLM client available for cooldown digest");
        return 0;
    };

    let mut total_written = 0usize;
    let mut processed = 0usize;
    let user_pending = candidates.iter().any(|c| !c.delegated);
    let delegated_quota = delegated_slot_quota(user_pending);
    let mut delegated_processed = 0usize;
    let mut state_dirty = false;

    for candidate in candidates {
        if processed >= MAX_SESSIONS_PER_TICK {
            break;
        }
        if candidate.delegated && delegated_processed >= delegated_quota {
            continue;
        }
        let Some((max_turn_index, transcript)) =
            load_new_completed_turns(&candidate.session_dir, candidate.after_turn_index)
        else {
            continue;
        };

        processed += 1;
        if candidate.delegated {
            delegated_processed += 1;
        }
        match run_digest_llm(&ai_client, &candidate, &transcript).await {
            Ok(extracted) => {
                let written = persist_extracted_memories(&candidate, extracted).await;
                total_written += written;
                mstate.sessions.insert(
                    candidate.session_id.clone(),
                    SessionDigestCursor {
                        last_digested_turn_index: Some(max_turn_index),
                        last_digested_at_ms: now_ms,
                        last_failed_at_ms: None,
                    },
                );
                state_dirty = true;
                if written > 0 {
                    log::info!(
                        "memory_maintenance: cooldown digest wrote {} Memory 2.0 entries from session {} (up to turn {})",
                        written,
                        candidate.session_id,
                        max_turn_index
                    );
                } else {
                    log::debug!(
                        "memory_maintenance: cooldown digest NO-OP for session {} (up to turn {})",
                        candidate.session_id,
                        max_turn_index
                    );
                }
            }
            Err(error) => {
                log::warn!(
                    "memory_maintenance: cooldown digest failed for session {}: {}",
                    candidate.session_id,
                    error
                );
                let entry = mstate
                    .sessions
                    .entry(candidate.session_id.clone())
                    .or_default();
                entry.last_failed_at_ms = Some(now_ms);
                state_dirty = true;
            }
        }
    }

    if state_dirty {
        save_maintenance_state(&state_path, &mstate);
    }
    total_written
}

async fn persist_extracted_memories(
    candidate: &DigestCandidateSession,
    extracted: Vec<ExtractedMemoryCandidate>,
) -> usize {
    if extracted.is_empty() {
        return 0;
    }
    let workspace_root = candidate.workspace_root.clone();
    let is_assistant = candidate.is_assistant;
    let assistant_id = candidate.assistant_id.clone();
    let engine = match tokio::task::spawn_blocking(move || {
        let roots = MemoryEngine::roots_for_workspace(
            Some(&workspace_root),
            is_assistant,
            assistant_id.as_deref(),
            None,
        )?;
        MemoryEngine::open(roots)
    })
    .await
    {
        Ok(Ok(engine)) => engine,
        Ok(Err(error)) => {
            log::warn!("memory_maintenance: failed to open MemoryEngine: {error}");
            return 0;
        }
        Err(error) => {
            log::warn!("memory_maintenance: MemoryEngine join error: {error}");
            return 0;
        }
    };

    let existing_texts: Vec<(MemoryScope, String)> = match engine
        .list(MemoryListOptions {
            scope: None,
            include_superseded: Some(false),
        })
        .await
    {
        Ok(snap) => snap
            .entries
            .into_iter()
            .map(|e| (e.scope, e.text))
            .collect(),
        Err(_) => Vec::new(),
    };

    let mut written_texts = existing_texts;
    let mut written_count = 0usize;
    let default_scope = if candidate.is_assistant {
        MemoryScope::Assistant
    } else {
        MemoryScope::Project
    };

    for item in extracted.into_iter().take(MAX_MEMORIES_PER_DIGEST) {
        let text = item.text.trim();
        if text.chars().count() < 12 || contains_secret_like_pattern(text) {
            continue;
        }
        let target_scope = match item
            .scope
            .as_deref()
            .map(|s| s.trim().to_ascii_lowercase())
            .as_deref()
        {
            Some("global") => MemoryScope::Global,
            Some("assistant") if candidate.is_assistant => MemoryScope::Assistant,
            Some("project") if !candidate.is_assistant => MemoryScope::Project,
            _ => default_scope,
        };
        let is_dup = written_texts.iter().any(|(scope, existing)| {
            *scope == target_scope && text_similarity(existing, text) >= DEDUP_SIMILARITY_THRESHOLD
        });
        if is_dup {
            continue;
        }
        let durability = match item
            .durability
            .as_deref()
            .map(|s| s.trim().to_ascii_lowercase())
            .as_deref()
        {
            Some("evergreen") => MemoryDurability::Evergreen,
            _ => MemoryDurability::Episodic,
        };
        let mut tags: Vec<String> = item
            .tags
            .into_iter()
            .map(|t| t.trim().to_ascii_lowercase())
            .filter(|t| !t.is_empty() && t.len() <= 32)
            .take(5)
            .collect();
        if !tags.iter().any(|t| t == "auto-digest") {
            tags.push("auto-digest".to_string());
        }

        match engine
            .remember(MemoryRememberRequest {
                text: text.to_string(),
                title: None,
                scope: Some(target_scope),
                durability: Some(durability),
                tags,
                pinned: false,
                topic: None,
                source: Some(format!("session-digest:{}", candidate.session_id)),
                supersedes: None,
            })
            .await
        {
            Ok(saved) => {
                written_texts.push((saved.scope, saved.text));
                written_count += 1;
            }
            Err(error) => {
                log::warn!(
                    "memory_maintenance: failed to persist digested memory for session {}: {}",
                    candidate.session_id,
                    error
                );
            }
        }
    }
    written_count
}

fn scope_has_markdown_files(root: &Path) -> bool {
    if root.join("MEMORY.md").is_file() {
        return true;
    }
    let topics = root.join("topics");
    if let Ok(entries) = std::fs::read_dir(topics) {
        return entries
            .flatten()
            .any(|e| e.path().extension().and_then(|s| s.to_str()) == Some("md"));
    }
    false
}

/// Runs periodic Memory 2.0 consolidation across Global + active local Assistant/Project
/// scopes at most once every `CONSOLIDATION_INTERVAL_MS` (6 hours).
pub(crate) async fn run_periodic_consolidation_if_due(app: &AppHandle, force: bool) -> usize {
    let Some(state_path) = maintenance_state_path() else {
        return 0;
    };
    let now_ms = now_epoch_ms();
    let mut mstate = load_maintenance_state(&state_path);
    if !force {
        if let Some(last) = mstate.last_consolidation_at_ms {
            if now_ms.saturating_sub(last) < CONSOLIDATION_INTERVAL_MS {
                return 0;
            }
        }
    }

    let app_state: tauri::State<'_, AppState> = app.state();
    let workspaces = collect_local_workspaces(app_state.inner()).await;
    let Ok(pm) = openbitfun_core::infrastructure::try_get_path_manager_arc() else {
        return 0;
    };

    let mut changed_scopes = 0usize;

    // 1. Global scope
    let global_root = pm.product_home_dir().join("memory");
    if scope_has_markdown_files(&global_root) {
        if let Ok(Ok(engine)) = tokio::task::spawn_blocking(|| {
            let roots = MemoryEngine::roots_for_workspace(None, false, None, None)?;
            MemoryEngine::open(roots)
        })
        .await
        {
            match engine.consolidate(MemoryScope::Global).await {
                Ok(plan) => {
                    if plan.changed() {
                        changed_scopes += 1;
                    }
                    log::info!("memory_maintenance: consolidated global scope: {}", plan.summary());
                }
                Err(error) => {
                    log::warn!("memory_maintenance: global consolidation failed: {error}");
                }
            }
        }
    }

    // 2. Local assistant & project scopes that have memory files
    let hidden_dir = openbitfun_core_types::product_identity::hidden_data_directory();
    for ws in workspaces {
        let is_assistant = ws.workspace_kind == WorkspaceKind::Assistant
            || pm.is_local_assistant_workspace_path(&ws.root_path.to_string_lossy());
        let (scope, memory_root) = if is_assistant {
            (MemoryScope::Assistant, ws.root_path.clone())
        } else {
            (
                MemoryScope::Project,
                ws.root_path.join(hidden_dir).join("memory"),
            )
        };
        if !scope_has_markdown_files(&memory_root) {
            continue;
        }
        let ws_root = ws.root_path.clone();
        let assistant_id = ws.assistant_id.clone();
        if let Ok(Ok(engine)) = tokio::task::spawn_blocking(move || {
            let roots = MemoryEngine::roots_for_workspace(
                Some(&ws_root),
                is_assistant,
                assistant_id.as_deref(),
                None,
            )?;
            MemoryEngine::open(roots)
        })
        .await
        {
            match engine.consolidate(scope).await {
                Ok(plan) => {
                    if plan.changed() {
                        changed_scopes += 1;
                    }
                    log::info!(
                        "memory_maintenance: consolidated {} ({}): {}",
                        scope.as_str(),
                        ws.root_path.display(),
                        plan.summary()
                    );
                }
                Err(error) => {
                    log::debug!(
                        "memory_maintenance: skipped consolidation for {}: {}",
                        ws.root_path.display(),
                        error
                    );
                }
            }
        }
    }

    mstate.last_consolidation_at_ms = Some(now_ms);
    save_maintenance_state(&state_path, &mstate);
    changed_scopes
}

/// Removes empty `~/.flint/memory/sessions/<id>` directories older than the grace window.
pub(crate) fn cleanup_empty_session_memory_dirs() -> usize {
    let Ok(pm) = openbitfun_core::infrastructure::try_get_path_manager_arc() else {
        return 0;
    };
    let sessions_root = pm.product_home_dir().join("memory").join("sessions");
    let Ok(entries) = std::fs::read_dir(&sessions_root) else {
        return 0;
    };
    let now = SystemTime::now();
    let grace = Duration::from_secs(EMPTY_SESSION_DIR_GRACE_SECS);
    let mut removed = 0usize;

    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        if scope_has_markdown_files(&dir) {
            continue;
        }
        let is_old = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age >= grace);
        if !is_old {
            continue;
        }
        if std::fs::remove_dir_all(&dir).is_ok() {
            removed += 1;
        }
    }
    if removed > 0 {
        log::info!(
            "memory_maintenance: cleaned up {} empty session memory director{}",
            removed,
            if removed == 1 { "y" } else { "ies" }
        );
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_flint_session_context_wrapper() {
        let raw = "<flint_session_context>\n# Persona\nsecret\n</flint_session_context>\n\nHello world";
        assert_eq!(strip_flint_session_context(raw), "Hello world");
    }

    #[test]
    fn parses_json_payload_with_surrounding_noise() {
        let raw = "Here is the result:\n```json\n{\"memories\":[{\"text\":\"Prefer remote build-host builds\",\"durability\":\"evergreen\",\"scope\":\"global\",\"tags\":[\"build\"]}]}\n```";
        let items = parse_digest_candidates(raw).expect("valid payload");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].text, "Prefer remote build-host builds");
    }

    #[test]
    fn rejects_secret_like_memory_text() {
        assert!(contains_secret_like_pattern("Use key sk-abc123456"));
        assert!(contains_secret_like_pattern("JWT eyJhbGciOiJIUzI1NiJ9.foo.bar"));
        assert!(!contains_secret_like_pattern("Use https://models.example.com/v1/embeddings with qwen3-vl-embedding-8b"));
    }

    #[test]
    fn delegation_detection_and_quota_are_prefix_and_label_driven() {
        assert!(is_delegated_session("flint-delegation-dlg_00f71127", None));
        assert!(is_delegated_session("subagent-00f71127", None));
        assert!(is_delegated_session("plain-id", Some(" Delegation ")));
        assert!(is_delegated_session("plain-id", Some("delegationChild")));
        assert!(is_delegated_session("plain-id", Some("delegation_child")));
        assert!(!is_delegated_session("plain-id", None));
        assert!(!is_delegated_session("plain-id", Some("normal")));
        // One delegated slot while a user session is pending; the full tick
        // once the user backlog is gone.
        assert_eq!(delegated_slot_quota(true), 1);
        assert_eq!(delegated_slot_quota(false), MAX_SESSIONS_PER_TICK);
    }

    #[test]
    fn digest_ordering_puts_user_sessions_before_delegation_backlog() {
        let candidate = |id: &str, delegated: bool, activity: u64| DigestCandidateSession {
            workspace_root: PathBuf::from("/tmp"),
            is_assistant: false,
            assistant_id: None,
            session_id: id.to_string(),
            session_name: None,
            session_dir: PathBuf::from("/tmp/session"),
            last_activity_ms: activity,
            after_turn_index: None,
            delegated,
        };
        // The delegated children cooled more recently than any user session:
        // the legacy recency order would have digested them first.
        let mut candidates = vec![
            candidate("dlg-newest", true, 900),
            candidate("dlg-second", true, 800),
            candidate("user-cold", false, 100),
            candidate("user-warm", false, 300),
        ];
        order_digest_candidates(&mut candidates);
        let order: Vec<&str> = candidates
            .iter()
            .map(|c| c.session_id.as_str())
            .collect();
        assert_eq!(order, ["user-warm", "user-cold", "dlg-newest", "dlg-second"]);
    }
}

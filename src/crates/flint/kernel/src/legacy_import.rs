//! Zero-dependency read-only deserializer & one-shot lazy importer for legacy `openbitfun`
//! sessions (Decision C1).
//!
//! Invariants:
//! 1. **Strictly read-only on legacy files**: `inspect_legacy_session`, `list_legacy_sessions`,
//!    and `lazy_import_legacy_session_into_tree` NEVER mutate, overwrite, or delete anything under
//!    the legacy `<sessions_root>/<session_id>/` directory.
//! 2. **One-shot lazy import**: when the user sends a new message to an old `openbitfun` session,
//!    its surviving `turns/turn-XXXX.json` history is imported once into a fresh `flint-kernel`
//!    `session.jsonl` whose `SessionHeader` records `imported_from_legacy_id`. Repeat calls are
//!    idempotent no-ops.
//! 3. **Phase 5 survival**: depends on zero `openbitfun-*` crates so legacy session browsing and
//!    lazy continuation keep working verbatim after old `agentic/*` and `execution/*` crates are
//!    removed.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::config::{ProviderKind, SessionMeta};
use crate::providers::Provider;
use crate::session_tree::{DisplayHint, SessionTree, SessionTreeError};
use crate::transcript::write_json_atomic;

#[derive(Debug, thiserror::Error)]
pub enum LegacyImportError {
    #[error("legacy session directory not found: {0}")]
    NotFound(PathBuf),
    #[error("I/O error reading legacy session: {0}")]
    Io(#[from] std::io::Error),
    #[error("failed to parse legacy session JSON ({path}): {source}")]
    Parse {
        path: PathBuf,
        source: serde_json::Error,
    },
    #[error("failed to write imported SessionTree: {0}")]
    Tree(#[from] SessionTreeError),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacySessionMetadata {
    #[serde(alias = "session_id")]
    pub session_id: String,
    #[serde(default, alias = "session_name")]
    pub session_name: String,
    #[serde(default, alias = "agent_type")]
    pub agent_type: String,
    #[serde(default, alias = "model_name")]
    pub model_name: String,
    #[serde(default, alias = "created_at")]
    pub created_at: u64,
    #[serde(default, alias = "last_active_at")]
    pub last_active_at: u64,
    #[serde(default, alias = "turn_count")]
    pub turn_count: usize,
    #[serde(default, alias = "message_count")]
    pub message_count: usize,
    #[serde(default, alias = "tool_call_count")]
    pub tool_call_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyUserMessage {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub timestamp: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyTextItem {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub content: String,
    #[serde(default, alias = "order_index")]
    pub order_index: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyThinkingItem {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyToolCall {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub input: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyToolResult {
    #[serde(default)]
    pub result: Value,
    #[serde(default)]
    pub success: bool,
    #[serde(default, alias = "result_for_assistant")]
    pub result_for_assistant: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyToolItem {
    #[serde(default)]
    pub id: String,
    #[serde(default, alias = "tool_name")]
    pub tool_name: String,
    #[serde(alias = "tool_call")]
    pub tool_call: LegacyToolCall,
    #[serde(default, alias = "tool_result")]
    pub tool_result: Option<LegacyToolResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyModelRound {
    #[serde(default)]
    pub id: String,
    #[serde(default, alias = "round_index")]
    pub round_index: usize,
    #[serde(default, alias = "text_items")]
    pub text_items: Vec<LegacyTextItem>,
    #[serde(default, alias = "tool_items")]
    pub tool_items: Vec<LegacyToolItem>,
    #[serde(default, alias = "thinking_items")]
    pub thinking_items: Vec<LegacyThinkingItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyDialogTurn {
    #[serde(default, alias = "turn_id")]
    pub turn_id: String,
    #[serde(default, alias = "turn_index")]
    pub turn_index: usize,
    #[serde(default, alias = "session_id")]
    pub session_id: String,
    #[serde(default)]
    pub timestamp: u64,
    #[serde(alias = "user_message")]
    pub user_message: LegacyUserMessage,
    #[serde(default, alias = "model_rounds")]
    pub model_rounds: Vec<LegacyModelRound>,
}

/// Complete read-only view of a legacy `openbitfun` session on disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacySessionView {
    pub metadata: LegacySessionMetadata,
    pub turns: Vec<LegacyDialogTurn>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LazyImportOutcome {
    /// Target `session.jsonl` already existed; left untouched.
    AlreadyImported,
    /// Imported `turns_imported` legacy turns (`wire_items_written` wire entries) into `session.jsonl`.
    Imported {
        legacy_session_id: String,
        turns_imported: usize,
        wire_items_written: usize,
    },
}

/// Pure read-only scan of all legacy `openbitfun` sessions under `legacy_sessions_root`.
pub fn list_legacy_sessions(legacy_sessions_root: &Path) -> Vec<LegacySessionMetadata> {
    let Ok(entries) = fs::read_dir(legacy_sessions_root) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let meta_path = entry.path().join("metadata.json");
        if !meta_path.is_file() {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&meta_path) else {
            continue;
        };
        if let Ok(meta) = serde_json::from_str::<LegacySessionMetadata>(&raw) {
            out.push(meta);
        }
    }
    out.sort_by(|a, b| b.last_active_at.cmp(&a.last_active_at));
    out
}

/// Strictly read-only inspection of one legacy `openbitfun` session directory.
pub fn inspect_legacy_session(
    legacy_session_dir: &Path,
) -> Result<LegacySessionView, LegacyImportError> {
    if !legacy_session_dir.is_dir() {
        return Err(LegacyImportError::NotFound(legacy_session_dir.to_path_buf()));
    }

    let meta_path = legacy_session_dir.join("metadata.json");
    let metadata = if meta_path.is_file() {
        let raw = fs::read_to_string(&meta_path)?;
        serde_json::from_str::<LegacySessionMetadata>(&raw).map_err(|source| {
            LegacyImportError::Parse {
                path: meta_path.clone(),
                source,
            }
        })?
    } else {
        let fallback_id = legacy_session_dir
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("legacy-session")
            .to_string();
        LegacySessionMetadata {
            session_id: fallback_id.clone(),
            session_name: fallback_id,
            agent_type: "Standard".to_string(),
            model_name: String::new(),
            created_at: 0,
            last_active_at: 0,
            turn_count: 0,
            message_count: 0,
            tool_call_count: 0,
        }
    };

    let mut turns = Vec::new();
    let turns_dir = legacy_session_dir.join("turns");
    if turns_dir.is_dir() {
        let mut files: Vec<PathBuf> = fs::read_dir(&turns_dir)?
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.is_file()
                    && p.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with("turn-") && n.ends_with(".json"))
            })
            .collect();
        files.sort();

        for path in files {
            let raw = fs::read_to_string(&path)?;
            let turn = serde_json::from_str::<LegacyDialogTurn>(&raw).map_err(|source| {
                LegacyImportError::Parse {
                    path: path.clone(),
                    source,
                }
            })?;
            turns.push(turn);
        }
        turns.sort_by_key(|t| t.turn_index);
    }

    Ok(LegacySessionView { metadata, turns })
}

fn summarize_legacy_round(round: &LegacyModelRound) -> String {
    let mut parts: Vec<String> = Vec::new();

    for text in &round.text_items {
        let trimmed = text.content.trim();
        if !trimmed.is_empty() {
            parts.push(trimmed.to_string());
        }
    }

    for tool in &round.tool_items {
        let result_preview = match &tool.tool_result {
            Some(res) => {
                if let Some(err) = res.error.as_deref().filter(|s| !s.trim().is_empty()) {
                    format!("error: {}", truncate_chars(err.trim(), 240))
                } else if let Some(rfa) = res
                    .result_for_assistant
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                {
                    truncate_chars(rfa.trim(), 400)
                } else if let Some(s) = res.result.as_str().filter(|s| !s.trim().is_empty()) {
                    truncate_chars(s.trim(), 400)
                } else if !res.result.is_null() {
                    truncate_chars(&res.result.to_string(), 400)
                } else if res.success {
                    "ok".to_string()
                } else {
                    "failed".to_string()
                }
            }
            None => "(no recorded result)".to_string(),
        };
        parts.push(format!("[tool {}] {}", tool.tool_name, result_preview));
    }

    parts.join("\n")
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let head: String = s.chars().take(max_chars).collect();
    format!("{head}…")
}

fn build_assistant_wire_item(provider: ProviderKind, text: &str) -> Value {
    match provider {
        ProviderKind::OpenAiResponses => json!({
            "type": "message",
            "role": "assistant",
            "status": "completed",
            "content": [{ "type": "output_text", "text": text }],
        }),
        ProviderKind::Anthropic => json!({
            "role": "assistant",
            "content": [{ "type": "text", "text": text }],
        }),
        ProviderKind::OpenAiChat => json!({
            "role": "assistant",
            "content": text,
        }),
        ProviderKind::GeminiNative => json!({
            "role": "model",
            "parts": [{ "text": text }],
        }),
    }
}

/// Lazily import a legacy `openbitfun` session into a brand-new `flint-kernel` `session.jsonl`.
///
/// - Never writes to or removes any file inside `legacy_session_dir`.
/// - Idempotent: if `target_jsonl_path` already exists, returns `AlreadyImported` without changes.
pub fn lazy_import_legacy_session_into_tree(
    legacy_session_dir: &Path,
    target_jsonl_path: &Path,
    workspace_hint: &str,
    preset_id: &str,
    target_provider: ProviderKind,
) -> Result<LazyImportOutcome, LegacyImportError> {
    if target_jsonl_path.exists() {
        return Ok(LazyImportOutcome::AlreadyImported);
    }

    let view = inspect_legacy_session(legacy_session_dir)?;
    let legacy_id = view.metadata.session_id.clone();

    let mut tree = SessionTree::open_or_create_with_origin(
        target_jsonl_path,
        workspace_hint,
        preset_id,
        Some(legacy_id.clone()),
    )?;

    let provider = Provider::new(target_provider);
    let mut wire_items_written = 0usize;

    for turn in &view.turns {
        let turn_id = if turn.turn_id.trim().is_empty() {
            format!("legacy_turn_{}", turn.turn_index)
        } else {
            turn.turn_id.clone()
        };

        let user_text = turn.user_message.content.trim();
        if !user_text.is_empty() {
            let user_wire = provider.user_message(&[json!({
                "type": "input_text",
                "text": user_text,
            })]);
            tree.append_wire_item(
                Some(turn_id.clone()),
                target_provider,
                user_wire,
                Some(DisplayHint {
                    role: Some("user".to_string()),
                    preview: Some(truncate_chars(user_text, 120)),
                    tool_name: None,
                }),
            )?;
            wire_items_written += 1;
        }

        let assistant_chunks: Vec<String> = turn
            .model_rounds
            .iter()
            .map(summarize_legacy_round)
            .filter(|s| !s.trim().is_empty())
            .collect();
        if !assistant_chunks.is_empty() {
            let combined = assistant_chunks.join("\n\n");
            let assistant_wire = build_assistant_wire_item(target_provider, &combined);
            tree.append_wire_item(
                Some(turn_id),
                target_provider,
                assistant_wire,
                Some(DisplayHint {
                    role: Some("assistant".to_string()),
                    preview: Some(truncate_chars(&combined, 120)),
                    tool_name: None,
                }),
            )?;
            wire_items_written += 1;
        }
    }

    let initial_turn = view
        .turns
        .iter()
        .map(|t| (t.turn_index as u64).saturating_add(1))
        .max()
        .unwrap_or(0)
        .max(view.turns.len() as u64)
        .max(view.metadata.turn_count as u64);
    if initial_turn > 0 {
        if let Some(session_dir) = target_jsonl_path.parent() {
            let meta_path = session_dir.join(".state").join("meta.json");
            if !meta_path.exists() {
                let mut meta = SessionMeta::default();
                meta.session_id = legacy_id.clone();
                meta.turn = initial_turn;
                let _ = write_json_atomic(&meta_path, &meta);
            }
        }
    }

    Ok(LazyImportOutcome::Imported {
        legacy_session_id: legacy_id,
        turns_imported: view.turns.len(),
        wire_items_written,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transcript::sha256_hex;

    fn write_sample_legacy_session(root: &Path, session_id: &str) -> PathBuf {
        let dir = root.join(session_id);
        let turns_dir = dir.join("turns");
        fs::create_dir_all(&turns_dir).unwrap();
        fs::write(
            dir.join("metadata.json"),
            serde_json::to_string_pretty(&json!({
                "sessionId": session_id,
                "sessionName": "Legacy Refactor Chat",
                "agentType": "Standard",
                "modelName": "claude-sonnet-4",
                "createdAt": 1700000000000u64,
                "lastActiveAt": 1700000050000u64,
                "turnCount": 2,
                "messageCount": 4,
                "toolCallCount": 1
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            turns_dir.join("turn-0000.json"),
            serde_json::to_string_pretty(&json!({
                "turnId": "turn-0",
                "turnIndex": 0,
                "sessionId": session_id,
                "timestamp": 1700000001000u64,
                "userMessage": { "id": "u0", "content": "Inspect Cargo.toml", "timestamp": 1700000001000u64 },
                "modelRounds": [{
                    "id": "r0",
                    "roundIndex": 0,
                    "textItems": [{ "id": "t0", "content": "I checked Cargo.toml." }],
                    "toolItems": [{
                        "id": "tc0",
                        "toolName": "Read",
                        "toolCall": { "id": "call_1", "input": { "path": "Cargo.toml" } },
                        "toolResult": { "result": "[package]\nname = \"demo\"", "success": true }
                    }],
                    "thinkingItems": []
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            turns_dir.join("turn-0001.json"),
            serde_json::to_string_pretty(&json!({
                "turnId": "turn-1",
                "turnIndex": 1,
                "sessionId": session_id,
                "timestamp": 1700000020000u64,
                "userMessage": { "id": "u1", "content": "Thanks!", "timestamp": 1700000020000u64 },
                "modelRounds": [{
                    "id": "r1",
                    "roundIndex": 0,
                    "textItems": [{ "id": "t1", "content": "You're welcome!" }],
                    "toolItems": [],
                    "thinkingItems": []
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        dir
    }

    #[test]
    fn read_only_inspection_and_lazy_import_preserve_legacy_files_and_work_across_providers() {
        let dir = tempfile::tempdir().unwrap();
        let legacy_root = dir.path().join("legacy-sessions");
        let legacy_dir = write_sample_legacy_session(&legacy_root, "old-sess-42");

        let meta_before = sha256_hex(&fs::read(legacy_dir.join("metadata.json")).unwrap());
        let turn0_before = sha256_hex(&fs::read(legacy_dir.join("turns/turn-0000.json")).unwrap());

        let listed = list_legacy_sessions(&legacy_root);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].session_id, "old-sess-42");

        let view = inspect_legacy_session(&legacy_dir).unwrap();
        assert_eq!(view.turns.len(), 2);
        assert_eq!(view.turns[0].user_message.content, "Inspect Cargo.toml");

        for provider in [
            ProviderKind::OpenAiResponses,
            ProviderKind::OpenAiChat,
            ProviderKind::Anthropic,
            ProviderKind::GeminiNative,
        ] {
            let target = dir
                .path()
                .join(format!("imported-{}", provider.as_str()))
                .join("session.jsonl");
            let outcome = lazy_import_legacy_session_into_tree(
                &legacy_dir,
                &target,
                "/repo",
                "standard",
                provider,
            )
            .unwrap();
            assert_eq!(
                outcome,
                LazyImportOutcome::Imported {
                    legacy_session_id: "old-sess-42".into(),
                    turns_imported: 2,
                    wire_items_written: 4,
                }
            );

            // Second call is strictly an idempotent no-op.
            let repeat = lazy_import_legacy_session_into_tree(
                &legacy_dir,
                &target,
                "/repo",
                "standard",
                provider,
            )
            .unwrap();
            assert_eq!(repeat, LazyImportOutcome::AlreadyImported);

            // Reloading verifies `imported_from_legacy_id` header and valid wire items.
            let tree = SessionTree::load(&target).unwrap();
            assert_eq!(tree.imported_from_legacy_id(), Some("old-sess-42"));
            let wire = tree.active_wire_items(provider);
            assert_eq!(wire.len(), 4);

            // `.state/meta.json` initializes `meta.turn` from imported turn count so
            // continuing the legacy session does not overwrite `turn-0000.json`.
            let meta_path = target.parent().unwrap().join(".state").join("meta.json");
            assert!(meta_path.is_file());
            let imported_meta: SessionMeta =
                serde_json::from_str(&fs::read_to_string(&meta_path).unwrap()).unwrap();
            assert_eq!(imported_meta.turn, 2);
        }

        // Legacy files MUST remain byte-for-byte unmodified.
        assert_eq!(
            meta_before,
            sha256_hex(&fs::read(legacy_dir.join("metadata.json")).unwrap())
        );
        assert_eq!(
            turn0_before,
            sha256_hex(&fs::read(legacy_dir.join("turns/turn-0000.json")).unwrap())
        );
    }
}

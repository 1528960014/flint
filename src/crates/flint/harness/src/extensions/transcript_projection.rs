//! Bidirectional `transcript.json` projection extension for `FreehandPreset` (Decision C1).
//!
//! Keeps `<session_dir>/transcript.json` synchronized with the active `SessionTree` wire items
//! while allowing the model (or human) to edit `transcript.json` directly via `bash`:
//! - Validates external edits before adoption (JSON validity, non-empty object `items`, and
//!   provider-specific tool-call / tool-result pairing integrity).
//! - Maintains a healthy `.bak` snapshot (`transcript.json.bak`) and automatically rolls back
//!   corrupted edits, surfacing a concise warning directly in `bash` output or on the next turn.
//! - Disables host-local disk projection automatically on remote (SSH) workspaces where the remote
//!   shell cannot access host-local `transcript.json`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use async_trait::async_trait;
use serde_json::Value;

use flint_kernel::transcript::{sha256_hex, write_transcript_atomic};
use flint_kernel::{
    BeforeTurnInput, ExtensionMountCtx, KernelExtension, ProviderKind, ToolOutput,
    TransformContextInput,
};

const BACKUP_FILE_NAME: &str = "transcript.json.bak";

/// Validate an externally edited `transcript.json` `items` array so malformed or unpaired
/// tool-call edits are caught and rolled back before breaking upstream provider APIs.
pub fn validate_external_transcript_items(
    items: &[Value],
    provider: ProviderKind,
) -> Result<(), String> {
    if items.is_empty() {
        return Err("`items` array cannot be empty".into());
    }
    for (idx, item) in items.iter().enumerate() {
        if !item.is_object() {
            return Err(format!("item[{idx}] must be a JSON object"));
        }
    }

    match provider {
        ProviderKind::OpenAiResponses => validate_openai_responses_pairing(items),
        ProviderKind::OpenAiChat => validate_openai_chat_pairing(items),
        ProviderKind::Anthropic => validate_anthropic_pairing(items),
        ProviderKind::GeminiNative => validate_gemini_pairing(items),
    }
}

fn validate_openai_responses_pairing(items: &[Value]) -> Result<(), String> {
    let mut seen_call_ids: HashSet<&str> = HashSet::new();
    for (idx, item) in items.iter().enumerate() {
        let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "function_call" => {
                if let Some(cid) = item.get("call_id").and_then(Value::as_str) {
                    if !cid.trim().is_empty() {
                        seen_call_ids.insert(cid);
                    }
                }
            }
            "function_call_output" => {
                let cid = item
                    .get("call_id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        format!("item[{idx}] `function_call_output` is missing `call_id`")
                    })?;
                if !seen_call_ids.contains(cid) {
                    return Err(format!(
                        "item[{idx}] `function_call_output` references unknown/deleted `call_id` `{cid}`"
                    ));
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn validate_openai_chat_pairing(items: &[Value]) -> Result<(), String> {
    let mut seen_call_ids: HashSet<&str> = HashSet::new();
    for (idx, item) in items.iter().enumerate() {
        let role = item.get("role").and_then(Value::as_str).unwrap_or("");
        if role == "assistant" {
            if let Some(calls) = item.get("tool_calls").and_then(Value::as_array) {
                for call in calls {
                    if let Some(id) = call.get("id").and_then(Value::as_str) {
                        if !id.trim().is_empty() {
                            seen_call_ids.insert(id);
                        }
                    }
                }
            }
        } else if role == "tool" {
            let cid = item
                .get("tool_call_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    format!("item[{idx}] `role=tool` message is missing `tool_call_id`")
                })?;
            if !seen_call_ids.contains(cid) {
                return Err(format!(
                    "item[{idx}] `role=tool` message references unknown/deleted `tool_call_id` `{cid}`"
                ));
            }
        }
    }
    Ok(())
}

fn validate_anthropic_pairing(items: &[Value]) -> Result<(), String> {
    let mut prev_assistant_tool_ids: HashSet<&str> = HashSet::new();
    for (idx, item) in items.iter().enumerate() {
        let role = item.get("role").and_then(Value::as_str).unwrap_or("");
        if role == "assistant" {
            prev_assistant_tool_ids.clear();
            if let Some(blocks) = item.get("content").and_then(Value::as_array) {
                for block in blocks {
                    if block.get("type").and_then(Value::as_str) == Some("tool_use") {
                        if let Some(id) = block.get("id").and_then(Value::as_str) {
                            if !id.trim().is_empty() {
                                prev_assistant_tool_ids.insert(id);
                            }
                        }
                    }
                }
            }
        } else if role == "user" {
            if let Some(blocks) = item.get("content").and_then(Value::as_array) {
                for block in blocks {
                    if block.get("type").and_then(Value::as_str) == Some("tool_result") {
                        let id = block
                            .get("tool_use_id")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| {
                                format!("item[{idx}] `tool_result` block is missing `tool_use_id`")
                            })?;
                        if !prev_assistant_tool_ids.contains(id) {
                            return Err(format!(
                                "item[{idx}] `tool_result` references `{id}` which is missing from the preceding assistant `tool_use` turn"
                            ));
                        }
                    }
                }
            }
            prev_assistant_tool_ids.clear();
        }
    }
    Ok(())
}

fn validate_gemini_pairing(items: &[Value]) -> Result<(), String> {
    let mut seen_call_names: HashSet<&str> = HashSet::new();
    for (idx, item) in items.iter().enumerate() {
        let Some(parts) = item.get("parts").and_then(Value::as_array) else {
            continue;
        };
        for part in parts {
            if let Some(fc) = part.get("functionCall") {
                if let Some(name) = fc.get("name").and_then(Value::as_str) {
                    if !name.trim().is_empty() {
                        seen_call_names.insert(name);
                    }
                }
            }
            if let Some(fr) = part.get("functionResponse") {
                let name = fr
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        format!("item[{idx}] `functionResponse` part is missing `name`")
                    })?;
                if !seen_call_names.contains(name) {
                    return Err(format!(
                        "item[{idx}] `functionResponse` references `{name}` without a preceding `functionCall`"
                    ));
                }
            }
        }
    }
    Ok(())
}

fn parse_and_validate_transcript(bytes: &[u8], provider: ProviderKind) -> Result<Vec<Value>, String> {
    let parsed: Value =
        serde_json::from_slice(bytes).map_err(|e| format!("invalid JSON syntax: {e}"))?;
    let items = parsed
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| "top-level `items` must be a JSON array".to_string())?;
    validate_external_transcript_items(items, provider)?;
    Ok(items.clone())
}

fn backup_path_for(transcript_path: &Path) -> PathBuf {
    transcript_path
        .parent()
        .map(|p| p.join(BACKUP_FILE_NAME))
        .unwrap_or_else(|| PathBuf::from(BACKUP_FILE_NAME))
}

fn write_backup_best_effort(transcript_path: &Path, raw: &[u8]) {
    let bak = backup_path_for(transcript_path);
    let _ = std::fs::write(&bak, raw);
}

#[derive(Default)]
struct ProjectionState {
    transcript_path: Option<PathBuf>,
    last_written_hash: Option<String>,
    last_good_bytes: Option<Vec<u8>>,
    provider: ProviderKind,
    disabled_for_remote: bool,
    pending_rollback_notice: Option<String>,
}

impl ProjectionState {
    fn restore_last_good(&mut self, fallback_items: Option<&[Value]>) -> bool {
        let Some(path) = self.transcript_path.clone() else {
            return false;
        };
        if let Some(good) = self.last_good_bytes.clone() {
            if std::fs::write(&path, &good).is_ok() {
                self.last_written_hash = Some(sha256_hex(&good));
                return true;
            }
        }
        let bak = backup_path_for(&path);
        if let Ok(bak_bytes) = std::fs::read(&bak) {
            if std::fs::write(&path, &bak_bytes).is_ok() {
                self.last_written_hash = Some(sha256_hex(&bak_bytes));
                self.last_good_bytes = Some(bak_bytes);
                return true;
            }
        }
        if let Some(items) = fallback_items {
            if let Ok(raw) = write_transcript_atomic(&path, items) {
                write_backup_best_effort(&path, &raw);
                self.last_written_hash = Some(sha256_hex(&raw));
                self.last_good_bytes = Some(raw);
                return true;
            }
        }
        false
    }
}

#[derive(Default)]
pub struct TranscriptProjectionExtension {
    state: Mutex<ProjectionState>,
}

impl TranscriptProjectionExtension {
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl KernelExtension for TranscriptProjectionExtension {
    fn id(&self) -> &str {
        "flint.freehand_transcript_projection"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        let path = ctx.session_dir.join("transcript.json");
        let is_remote = ctx.ports.workspace.is_remote();
        if let Ok(mut guard) = self.state.lock() {
            guard.transcript_path = Some(path);
            guard.last_written_hash = None;
            guard.last_good_bytes = None;
            guard.provider = ctx.config.provider;
            guard.disabled_for_remote = is_remote;
            guard.pending_rollback_notice = None;
        }
        Ok(())
    }

    async fn before_turn(&self, input: &mut BeforeTurnInput) {
        if let Ok(mut guard) = self.state.lock() {
            if let Some(notice) = guard.pending_rollback_notice.take() {
                input.prepended_notes.push(notice);
            }
        }
    }

    async fn after_tool_call(
        &self,
        tool_name: &str,
        _call_id: &str,
        _args: &Value,
        output: &mut ToolOutput,
    ) {
        if !tool_name.eq_ignore_ascii_case("bash") {
            return;
        }
        let Ok(mut guard) = self.state.lock() else {
            return;
        };
        if guard.disabled_for_remote {
            return;
        }
        let Some(path) = guard.transcript_path.clone() else {
            return;
        };
        let Some(prev_hash) = guard.last_written_hash.clone() else {
            return;
        };
        let Ok(disk_bytes) = std::fs::read(&path) else {
            return;
        };
        let disk_hash = sha256_hex(&disk_bytes);
        if disk_hash == prev_hash {
            return;
        }

        if let Err(reason) = parse_and_validate_transcript(&disk_bytes, guard.provider) {
            guard.restore_last_good(None);
            let msg = format!(
                "[Freehand transcript guard] Rejected and rolled back invalid edit to transcript.json ({reason}). Previous healthy transcript restored."
            );
            if !output.content_for_llm.is_empty() && !output.content_for_llm.ends_with('\n') {
                output.content_for_llm.push('\n');
            }
            output.content_for_llm.push_str(&msg);
        }
    }

    async fn transform_context(&self, ctx: &mut TransformContextInput<'_>) {
        let Ok(mut guard) = self.state.lock() else {
            return;
        };
        if guard.disabled_for_remote {
            return;
        }
        guard.provider = ctx.provider;
        let Some(path) = guard.transcript_path.clone() else {
            return;
        };

        // If `transcript.json` exists and its hash differs from our last write, validate before
        // adopting the model's or user's manual edits for the outgoing request.
        if let (Some(prev_hash), Ok(disk_bytes)) = (&guard.last_written_hash, std::fs::read(&path))
        {
            let disk_hash = sha256_hex(&disk_bytes);
            if disk_hash != *prev_hash {
                match parse_and_validate_transcript(&disk_bytes, ctx.provider) {
                    Ok(items) => {
                        if let Some(prev_good) = guard.last_good_bytes.as_deref() {
                            write_backup_best_effort(&path, prev_good);
                        }
                        *ctx.wire_items = items;
                        guard.last_written_hash = Some(disk_hash);
                        guard.last_good_bytes = Some(disk_bytes);
                        guard.pending_rollback_notice = None;
                        return;
                    }
                    Err(reason) => {
                        guard.restore_last_good(Some(ctx.wire_items));
                        guard.pending_rollback_notice = Some(format!(
                            "[Freehand transcript guard] Rejected and rolled back invalid edit to transcript.json ({reason}). Previous healthy transcript restored."
                        ));
                        return;
                    }
                }
            }
        }

        // Otherwise project the active branch's wire items to disk atomically and refresh `.bak`.
        if let Ok(raw) = write_transcript_atomic(&path, ctx.wire_items) {
            write_backup_best_effort(&path, &raw);
            guard.last_written_hash = Some(sha256_hex(&raw));
            guard.last_good_bytes = Some(raw);
        }
    }

    fn validate_compaction_projection(&self, active: &[Value]) -> Result<(), String> {
        let mut state = self.state.lock().map_err(|e| e.to_string())?;
        if state.disabled_for_remote {
            return Ok(());
        }
        let Some(path) = &state.transcript_path else {
            return Ok(());
        };
        let bytes = match std::fs::read(path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                state.last_written_hash = None;
                return Ok(());
            }
            Err(e) => return Err(e.to_string()),
        };
        // The file is normally the last outgoing prefix (without the latest response).
        let doc: Value = serde_json::from_slice(&bytes)
            .map_err(|e| format!("Cannot compact edited transcript.json: {e}"))?;
        if !doc["items"]
            .as_array()
            .is_some_and(|items| active.starts_with(items))
        {
            return Err(
                "Cannot compact: transcript.json contains edits not present in the active branch"
                    .into(),
            );
        }
        state.last_written_hash = Some(sha256_hex(&bytes));
        Ok(())
    }

    fn project_compacted_context(&self, next: &[Value]) -> Result<(), String> {
        let mut state = self.state.lock().map_err(|e| e.to_string())?;
        if state.disabled_for_remote {
            return Ok(());
        }
        let Some(path) = state.transcript_path.clone() else {
            return Ok(());
        };
        let hash = match std::fs::read(&path) {
            Ok(bytes) => Some(sha256_hex(&bytes)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.to_string()),
        };
        if hash != state.last_written_hash {
            return Err(
                "transcript.json changed during compaction; preserved external edits".into(),
            );
        }
        let raw = write_transcript_atomic(&path, next).map_err(|e| e.to_string())?;
        write_backup_best_effort(&path, &raw);
        state.last_written_hash = Some(sha256_hex(&raw));
        state.last_good_bytes = Some(raw);
        Ok(())
    }

    async fn on_branch_switch(&self, _new_leaf_id: &flint_kernel::EntryId) {
        if let Ok(mut guard) = self.state.lock() {
            // Reset hash so the next round re-projects the newly selected branch to transcript.json.
            guard.last_written_hash = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flint_kernel::{
        ExtensionRuntime, HostPorts, KernelConfig, ProviderKind, ScopeId, ToolRegistry,
    };
    use serde_json::json;

    #[test]
    fn compaction_projects_only_if_editable_transcript_still_matches() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transcript.json");
        let ext = TranscriptProjectionExtension::new();
        ext.state.lock().unwrap().transcript_path = Some(path.clone());
        let original = vec![json!({"role":"user","content":"original"})];
        write_transcript_atomic(&path, &original).unwrap();
        ext.validate_compaction_projection(&original).unwrap();
        let edited = vec![json!({"role":"user","content":"external edit"})];
        write_transcript_atomic(&path, &edited).unwrap();
        assert!(ext.validate_compaction_projection(&original).is_err());
        assert!(ext.project_compacted_context(&original).is_err());
        let doc: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(doc["items"], json!(edited));
        ext.validate_compaction_projection(&edited).unwrap();
        ext.project_compacted_context(&original).unwrap();
        let doc: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(doc["items"], json!(original));
    }

    #[tokio::test]
    async fn transcript_projection_writes_and_adopts_external_edits() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.path().to_path_buf();
        let ports = HostPorts::local_default(dir.path());
        let tools = ToolRegistry::new();
        let runtime = ExtensionRuntime::new();
        let scope = ScopeId::new();

        let sdir = dir.path().to_path_buf();
        runtime
            .mount(
                scope,
                std::sync::Arc::new(TranscriptProjectionExtension::new()),
                &tools,
                "s1",
                &sdir,
                &cfg,
                &ports,
            )
            .await
            .unwrap();

        let mut items = vec![json!({ "role": "user", "content": "hello" })];
        runtime
            .run_transform_context(&mut TransformContextInput {
                session_id: "s1",
                turn_id: "t1",
                round_index: 1,
                provider: ProviderKind::OpenAiChat,
                config: &cfg,
                wire_items: &mut items,
            })
            .await;

        let path = dir.path().join("transcript.json");
        assert!(path.exists());
        assert!(dir.path().join(BACKUP_FILE_NAME).exists());
        let on_disk = std::fs::read_to_string(&path).unwrap();
        assert!(on_disk.contains("\"hello\""));

        // Simulate model editing transcript.json directly via bash
        std::fs::write(
            &path,
            serde_json::to_string_pretty(&json!({
                "items": [{ "role": "user", "content": "pruned-context" }]
            }))
            .unwrap(),
        )
        .unwrap();

        runtime
            .run_transform_context(&mut TransformContextInput {
                session_id: "s1",
                turn_id: "t1",
                round_index: 2,
                provider: ProviderKind::OpenAiChat,
                config: &cfg,
                wire_items: &mut items,
            })
            .await;

        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["content"], "pruned-context");
    }

    #[tokio::test]
    async fn invalid_transcript_edit_is_rolled_back_and_reported_immediately() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.path().to_path_buf();
        cfg.provider = ProviderKind::Anthropic;
        let ports = HostPorts::local_default(dir.path());
        let tools = ToolRegistry::new();
        let runtime = ExtensionRuntime::new();
        let scope = ScopeId::new();

        let sdir = dir.path().to_path_buf();
        runtime
            .mount(
                scope,
                std::sync::Arc::new(TranscriptProjectionExtension::new()),
                &tools,
                "s1",
                &sdir,
                &cfg,
                &ports,
            )
            .await
            .unwrap();

        let mut items = vec![json!({ "role": "user", "content": "initial-prompt" })];
        runtime
            .run_transform_context(&mut TransformContextInput {
                session_id: "s1",
                turn_id: "t1",
                round_index: 1,
                provider: ProviderKind::Anthropic,
                config: &cfg,
                wire_items: &mut items,
            })
            .await;

        let path = dir.path().join("transcript.json");
        // Corrupt edit: orphaned Anthropic tool_result without matching preceding tool_use.
        std::fs::write(
            &path,
            serde_json::to_string(&json!({
                "items": [{
                    "role": "user",
                    "content": [{ "type": "tool_result", "tool_use_id": "missing_id", "content": "ok" }]
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        let mut bash_out = ToolOutput::text("edited transcript");
        runtime
            .run_after_tool_call("bash", "c1", &json!({}), &mut bash_out)
            .await;

        assert!(
            bash_out
                .content_for_llm
                .contains("[Freehand transcript guard] Rejected and rolled back"),
            "expected immediate rollback notice in bash output, got: {}",
            bash_out.content_for_llm
        );
        let restored = std::fs::read_to_string(&path).unwrap();
        assert!(restored.contains("initial-prompt"));

        // Corrupt JSON outside bash (e.g. external edit between turns) is rolled back in transform_context.
        std::fs::write(&path, "{not valid json").unwrap();
        runtime
            .run_transform_context(&mut TransformContextInput {
                session_id: "s1",
                turn_id: "t1",
                round_index: 2,
                provider: ProviderKind::Anthropic,
                config: &cfg,
                wire_items: &mut items,
            })
            .await;
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["content"], "initial-prompt");
        let restored_again = std::fs::read_to_string(&path).unwrap();
        assert!(restored_again.contains("initial-prompt"));
    }

    #[test]
    fn validator_catches_orphan_tool_outputs_across_providers() {
        assert!(validate_external_transcript_items(&[], ProviderKind::OpenAiResponses).is_err());
        assert!(validate_external_transcript_items(
            &[json!({ "type": "function_call_output", "call_id": "orphan", "output": "x" })],
            ProviderKind::OpenAiResponses
        )
        .is_err());
        assert!(validate_external_transcript_items(
            &[
                json!({ "type": "function_call", "call_id": "c1", "name": "bash", "arguments": "{}" }),
                json!({ "type": "function_call_output", "call_id": "c1", "output": "ok" })
            ],
            ProviderKind::OpenAiResponses
        )
        .is_ok());
        assert!(validate_external_transcript_items(
            &[json!({ "role": "tool", "tool_call_id": "orphan", "content": "x" })],
            ProviderKind::OpenAiChat
        )
        .is_err());
        assert!(validate_external_transcript_items(
            &[json!({ "role": "user", "parts": [{ "functionResponse": { "name": "bash", "response": {} } }] })],
            ProviderKind::GeminiNative
        )
        .is_err());
    }
}

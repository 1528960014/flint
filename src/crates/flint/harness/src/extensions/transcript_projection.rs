//! Bidirectional `transcript.json` projection extension for `FreehandPreset` (Decision C1).
//!
//! Keeps `<session_dir>/transcript.json` synchronized with the active `SessionTree` wire items
//! while allowing the model (or human) to edit `transcript.json` directly via `bash`:
//! - Before each model round (`transform_context`), if `transcript.json` was modified externally
//!   since our last atomic write (detected via SHA-256), its edited `items` array overrides the
//!   outgoing wire view seamlessly.
//! - Otherwise, writes the current active `wire_items` atomically via `write_transcript_atomic`
//!   so `transcript.json` is always inspectable and editable on disk.

use std::path::PathBuf;
use std::sync::Mutex;

use async_trait::async_trait;
use serde_json::Value;

use flint_kernel::transcript::{sha256_hex, write_transcript_atomic};
use flint_kernel::{ExtensionMountCtx, KernelExtension, TransformContextInput};

#[derive(Default)]
struct ProjectionState {
    transcript_path: Option<PathBuf>,
    last_written_hash: Option<String>,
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
        if let Ok(mut guard) = self.state.lock() {
            guard.transcript_path = Some(path);
            guard.last_written_hash = None;
        }
        Ok(())
    }

    async fn transform_context(&self, ctx: &mut TransformContextInput<'_>) {
        let Ok(mut guard) = self.state.lock() else {
            return;
        };
        let Some(path) = guard.transcript_path.clone() else {
            return;
        };

        // If `transcript.json` exists and its hash differs from our last write, adopt the model's
        // or user's manual edits for the outgoing request.
        if let (Some(prev_hash), Ok(disk_bytes)) = (&guard.last_written_hash, std::fs::read(&path))
        {
            let disk_hash = sha256_hex(&disk_bytes);
            if disk_hash != *prev_hash {
                if let Ok(parsed) = serde_json::from_slice::<Value>(&disk_bytes) {
                    if let Some(items) = parsed.get("items").and_then(Value::as_array) {
                        *ctx.wire_items = items.clone();
                        guard.last_written_hash = Some(disk_hash);
                        return;
                    }
                }
            }
        }

        // Otherwise project the active branch's wire items to disk atomically.
        if let Ok(raw) = write_transcript_atomic(&path, ctx.wire_items) {
            guard.last_written_hash = Some(sha256_hex(&raw));
        }
    }

    fn validate_compaction_projection(&self, active: &[Value]) -> Result<(), String> {
        let mut state = self.state.lock().map_err(|e| e.to_string())?;
        let Some(path) = &state.transcript_path else { return Ok(()) };
        let bytes = match std::fs::read(path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => { state.last_written_hash = None; return Ok(()); }
            Err(e) => return Err(e.to_string()),
        };
        // The file is normally the last outgoing prefix (without the latest response).
        let doc: Value = serde_json::from_slice(&bytes).map_err(|e| format!("Cannot compact edited transcript.json: {e}"))?;
        if !doc["items"].as_array().is_some_and(|items| active.starts_with(items)) {
            return Err("Cannot compact: transcript.json contains edits not present in the active branch".into());
        }
        state.last_written_hash = Some(sha256_hex(&bytes));
        Ok(())
    }

    fn project_compacted_context(&self, next: &[Value]) -> Result<(), String> {
        let mut state = self.state.lock().map_err(|e| e.to_string())?;
        let Some(path) = &state.transcript_path else { return Ok(()) };
        let hash = match std::fs::read(path) {
            Ok(bytes) => Some(sha256_hex(&bytes)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.to_string()),
        };
        if hash != state.last_written_hash {
            return Err("transcript.json changed during compaction; preserved external edits".into());
        }
        let raw = write_transcript_atomic(path, next).map_err(|e| e.to_string())?;
        state.last_written_hash = Some(sha256_hex(&raw));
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
    use flint_kernel::{ExtensionRuntime, HostPorts, KernelConfig, ProviderKind, ScopeId, ToolRegistry};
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
        write_transcript_atomic(&path,&edited).unwrap();
        assert!(ext.validate_compaction_projection(&original).is_err());
        assert!(ext.project_compacted_context(&original).is_err());
        let doc: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(doc["items"],json!(edited));
        ext.validate_compaction_projection(&edited).unwrap();
        ext.project_compacted_context(&original).unwrap();
        let doc: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(doc["items"],json!(original));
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
}

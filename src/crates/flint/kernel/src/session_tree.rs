//! Pi-inspired tree-structured JSONL session store (`session.jsonl`).
//!
//! Every entry carries `(id, parent_id)` forming an append-only DAG inside a single JSONL file:
//! - Linear chat is simply a single chain (`active_leaf_id` moves forward on each append).
//! - Rewinding, forking, or `/tree` navigation is an O(1) switch of `active_leaf_id` without
//!   destroying earlier attempts.
//! - Compaction appends a `Compaction` summary node whose `kept_from_entry_id` marks the retained
//!   tail; rebuilding active wire context stops at the latest compaction boundary on the active path.
//! - Native wire items are stored verbatim (`serde_json::Value`) so prompt-cache prefixes and
//!   provider reasoning signatures never undergo lossy intermediate round-trips.

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::ProviderKind;

/// Monotonic unique identifier for one node in a `SessionTree`.
pub type EntryId = String;

static ENTRY_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_entry_id() -> EntryId {
    let ts_ms = unix_now_ms();
    let seq = ENTRY_SEQ.fetch_add(1, Ordering::Relaxed);
    let rand_tail = &uuid::Uuid::new_v4().simple().to_string()[..8];
    format!("e_{ts_ms:013}_{seq:04}_{rand_tail}")
}

pub fn unix_now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckpointBoundary {
    BeforeTurn,
    AfterTurn,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayHint {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SessionEntryKind {
    SessionHeader {
        schema_version: u32,
        workspace_hint: String,
        preset_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        imported_from_legacy_id: Option<String>,
    },
    WireItem {
        provider: ProviderKind,
        wire: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        display_hint: Option<DisplayHint>,
    },
    Compaction {
        summary: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kept_from_entry_id: Option<EntryId>,
        tokens_before: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        archive_ref: Option<String>,
    },
    BranchSummary {
        from_leaf_id: EntryId,
        summary: String,
    },
    ModeSwitch {
        from_preset: String,
        to_preset: String,
    },
    ModelSwitch {
        provider: ProviderKind,
        model_id: String,
    },
    CheckpointRef {
        checkpoint_id: String,
        boundary: CheckpointBoundary,
    },
    ExtensionState {
        extension_id: String,
        payload: Value,
    },
    /// Records an explicit leaf pointer change so reloading restores the exact active branch.
    LeafPointer {
        target_entry_id: EntryId,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionEntry {
    pub id: EntryId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<EntryId>,
    pub timestamp_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(flatten)]
    pub kind: SessionEntryKind,
}

/// Lightweight node descriptor for UI `/tree` visualization.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeNodeSummary {
    pub id: EntryId,
    pub parent_id: Option<EntryId>,
    pub turn_id: Option<String>,
    pub kind_label: String,
    pub preview: String,
    pub is_active_leaf: bool,
    pub is_on_active_path: bool,
    pub child_count: usize,
}

#[derive(Debug, thiserror::Error)]
pub enum SessionTreeError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("serialization error: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("entry not found: {0}")]
    EntryNotFound(EntryId),
}

/// Append-only tree-structured session log with O(1) branch switching.
pub struct SessionTree {
    path: Option<PathBuf>,
    entries: Vec<SessionEntry>,
    index: HashMap<EntryId, usize>,
    children: HashMap<EntryId, Vec<EntryId>>,
    active_leaf_id: Option<EntryId>,
}

impl SessionTree {
    /// Create a purely in-memory `SessionTree` (useful for tests and ephemeral subagents).
    pub fn in_memory(workspace_hint: impl Into<String>, preset_id: impl Into<String>) -> Self {
        let mut tree = Self {
            path: None,
            entries: Vec::new(),
            index: HashMap::new(),
            children: HashMap::new(),
            active_leaf_id: None,
        };
        let _ = tree.append(
            None,
            SessionEntryKind::SessionHeader {
                schema_version: 1,
                workspace_hint: workspace_hint.into(),
                preset_id: preset_id.into(),
                imported_from_legacy_id: None,
            },
        );
        tree
    }

    /// Open an existing `session.jsonl` or initialize a new one on disk.
    pub fn open_or_create(
        path: impl AsRef<Path>,
        workspace_hint: impl Into<String>,
        preset_id: impl Into<String>,
    ) -> Result<Self, SessionTreeError> {
        Self::open_or_create_with_origin(path, workspace_hint, preset_id, None)
    }

    /// Open an existing `session.jsonl` or initialize a new one recording an optional legacy
    /// `openbitfun` session ID in its `SessionHeader` (Decision C1).
    pub fn open_or_create_with_origin(
        path: impl AsRef<Path>,
        workspace_hint: impl Into<String>,
        preset_id: impl Into<String>,
        imported_from_legacy_id: Option<String>,
    ) -> Result<Self, SessionTreeError> {
        let path = path.as_ref().to_path_buf();
        if path.exists() {
            return Self::load(&path);
        }
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut tree = Self {
            path: Some(path),
            entries: Vec::new(),
            index: HashMap::new(),
            children: HashMap::new(),
            active_leaf_id: None,
        };
        tree.append(
            None,
            SessionEntryKind::SessionHeader {
                schema_version: 1,
                workspace_hint: workspace_hint.into(),
                preset_id: preset_id.into(),
                imported_from_legacy_id,
            },
        )?;
        Ok(tree)
    }

    /// Return the legacy `openbitfun` session ID recorded in the header, if lazily imported.
    pub fn imported_from_legacy_id(&self) -> Option<&str> {
        self.entries.iter().find_map(|e| match &e.kind {
            SessionEntryKind::SessionHeader {
                imported_from_legacy_id,
                ..
            } => imported_from_legacy_id.as_deref(),
            _ => None,
        })
    }

    /// Load an existing `session.jsonl`, gracefully skipping any torn trailing line from a crash.
    pub fn load(path: impl AsRef<Path>) -> Result<Self, SessionTreeError> {
        let path = path.as_ref().to_path_buf();
        let file = fs::File::open(&path)?;
        let reader = BufReader::new(file);

        let mut tree = Self {
            path: Some(path),
            entries: Vec::new(),
            index: HashMap::new(),
            children: HashMap::new(),
            active_leaf_id: None,
        };

        for line in reader.lines() {
            let line = line?;
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(entry) = serde_json::from_str::<SessionEntry>(trimmed) else {
                // Skip malformed/torn trailing line after sudden power loss.
                continue;
            };
            tree.ingest_entry(entry);
        }
        Ok(tree)
    }

    fn ingest_entry(&mut self, entry: SessionEntry) {
        if let SessionEntryKind::LeafPointer { ref target_entry_id } = entry.kind {
            if self.index.contains_key(target_entry_id) {
                self.active_leaf_id = Some(target_entry_id.clone());
            }
            return;
        }
        let id = entry.id.clone();
        if let Some(parent) = entry.parent_id.clone() {
            self.children.entry(parent).or_default().push(id.clone());
        }
        let pos = self.entries.len();
        self.entries.push(entry);
        self.index.insert(id.clone(), pos);
        self.active_leaf_id = Some(id);
    }

    fn persist_entry(&self, entry: &SessionEntry) -> Result<(), SessionTreeError> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut file = OpenOptions::new().create(true).append(true).open(path)?;
        let line = serde_json::to_string(entry)?;
        file.write_all(line.as_bytes())?;
        file.write_all(b"\n")?;
        file.flush()?;
        Ok(())
    }

    /// Append a new child entry under the current `active_leaf_id` and advance `active_leaf_id`.
    pub fn append(
        &mut self,
        turn_id: Option<String>,
        kind: SessionEntryKind,
    ) -> Result<EntryId, SessionTreeError> {
        let parent_id = self.active_leaf_id.clone();
        self.append_with_parent(parent_id, turn_id, kind)
    }

    /// Append a new entry attached to a specific `parent_id` (forking if `parent_id != active_leaf_id`).
    pub fn append_with_parent(
        &mut self,
        parent_id: Option<EntryId>,
        turn_id: Option<String>,
        kind: SessionEntryKind,
    ) -> Result<EntryId, SessionTreeError> {
        if let Some(ref pid) = parent_id {
            if !self.index.contains_key(pid) {
                return Err(SessionTreeError::EntryNotFound(pid.clone()));
            }
        }
        let entry = SessionEntry {
            id: next_entry_id(),
            parent_id,
            timestamp_ms: unix_now_ms(),
            turn_id,
            kind,
        };
        self.persist_entry(&entry)?;
        let id = entry.id.clone();
        self.ingest_entry(entry);
        Ok(id)
    }

    /// Convenience helper to append one native wire item on the active branch.
    pub fn append_wire_item(
        &mut self,
        turn_id: Option<String>,
        provider: ProviderKind,
        wire: Value,
        display_hint: Option<DisplayHint>,
    ) -> Result<EntryId, SessionTreeError> {
        self.append(
            turn_id,
            SessionEntryKind::WireItem {
                provider,
                wire,
                display_hint,
            },
        )
    }

    /// Switch the active branch leaf to `target_entry_id` (O(1) navigation / rewind / fork prep).
    /// Optionally appends a `BranchSummary` node capturing lessons from the previous branch.
    pub fn switch_branch(
        &mut self,
        target_entry_id: &str,
        branch_summary: Option<String>,
    ) -> Result<EntryId, SessionTreeError> {
        if !self.index.contains_key(target_entry_id) {
            return Err(SessionTreeError::EntryNotFound(target_entry_id.to_string()));
        }
        let prev_leaf = self.active_leaf_id.clone();
        self.active_leaf_id = Some(target_entry_id.to_string());

        let ptr = SessionEntry {
            id: next_entry_id(),
            parent_id: None,
            timestamp_ms: unix_now_ms(),
            turn_id: None,
            kind: SessionEntryKind::LeafPointer {
                target_entry_id: target_entry_id.to_string(),
            },
        };
        self.persist_entry(&ptr)?;

        if let (Some(from_leaf_id), Some(summary)) = (prev_leaf, branch_summary) {
            if !summary.trim().is_empty() {
                return self.append(
                    None,
                    SessionEntryKind::BranchSummary {
                        from_leaf_id,
                        summary,
                    },
                );
            }
        }
        Ok(target_entry_id.to_string())
    }

    /// Current active leaf entry ID.
    pub fn active_leaf_id(&self) -> Option<&str> {
        self.active_leaf_id.as_deref()
    }

    /// Total persisted nodes across all branches.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn get(&self, id: &str) -> Option<&SessionEntry> {
        self.index.get(id).and_then(|&idx| self.entries.get(idx))
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    /// Walk from root down to `active_leaf_id` in chronological order.
    pub fn active_branch(&self) -> Vec<&SessionEntry> {
        let mut chain = Vec::new();
        let mut cursor = self.active_leaf_id.as_deref();
        let mut visited = HashSet::new();
        while let Some(id) = cursor {
            if !visited.insert(id) {
                break;
            }
            let Some(entry) = self.get(id) else {
                break;
            };
            chain.push(entry);
            cursor = entry.parent_id.as_deref();
        }
        chain.reverse();
        chain
    }

    /// Reconstruct the active wire-format item sequence for `target_provider`.
    ///
    /// Stops at the most recent `Compaction` entry along the active path (if any), converting
    /// cross-provider items seamlessly via `transcript::convert_transcript` when a `ModelSwitch`
    /// changed wire formats mid-session.
    pub fn active_wire_items(&self, target_provider: ProviderKind) -> Vec<Value> {
        let branch = self.active_branch();
        // Find the latest Compaction node on the active branch (if any).
        let compaction_idx = branch
            .iter()
            .rposition(|e| matches!(e.kind, SessionEntryKind::Compaction { .. }));

        let mut out: Vec<Value> = Vec::new();
        let start_idx = if let Some(cidx) = compaction_idx {
            if let SessionEntryKind::Compaction {
                summary,
                kept_from_entry_id,
                ..
            } = &branch[cidx].kind
            {
                let summary_msg = crate::providers::Provider::new(target_provider).user_message(&[
                    serde_json::json!({
                        "type": "input_text",
                        "text": format!(
                            "{}{summary}{}",
                            crate::compaction::SUMMARY_PREFIX,
                            crate::compaction::SUMMARY_SUFFIX
                        )
                    }),
                ]);
                out.push(summary_msg);
                if let Some(kept_id) = kept_from_entry_id {
                    branch
                        .iter()
                        .position(|e| &e.id == kept_id)
                        .unwrap_or(cidx + 1)
                } else {
                    cidx + 1
                }
            } else {
                0
            }
        } else {
            0
        };

        let mut run_provider: Option<ProviderKind> = None;
        let mut run_items: Vec<Value> = Vec::new();

        let flush_run = |out: &mut Vec<Value>,
                         run_provider: &mut Option<ProviderKind>,
                         run_items: &mut Vec<Value>| {
            if let Some(src) = run_provider.take() {
                if !run_items.is_empty() {
                    let converted =
                        crate::transcript::convert_transcript(run_items, src, target_provider);
                    out.extend(converted);
                    run_items.clear();
                }
            }
        };

        for entry in &branch[start_idx..] {
            match &entry.kind {
                SessionEntryKind::WireItem { provider, wire, .. } => {
                    if run_provider != Some(*provider) {
                        flush_run(&mut out, &mut run_provider, &mut run_items);
                        run_provider = Some(*provider);
                    }
                    run_items.push(wire.clone());
                }
                SessionEntryKind::BranchSummary { summary, .. } => {
                    flush_run(&mut out, &mut run_provider, &mut run_items);
                    let note = crate::providers::Provider::new(target_provider).user_message(&[
                        serde_json::json!({
                            "type": "input_text",
                            "text": format!("[branch summary]\n{summary}")
                        }),
                    ]);
                    out.push(note);
                }
                _ => {}
            }
        }
        flush_run(&mut out, &mut run_provider, &mut run_items);
        out
    }

    /// Return a UI-friendly summary of every node in the tree with active-path flags.
    pub fn tree_summary(&self) -> Vec<TreeNodeSummary> {
        let active_set: HashSet<&str> = self
            .active_branch()
            .into_iter()
            .map(|e| e.id.as_str())
            .collect();
        self.entries
            .iter()
            .map(|e| {
                let (kind_label, preview) = match &e.kind {
                    SessionEntryKind::SessionHeader { preset_id, .. } => {
                        ("header".to_string(), format!("preset: {preset_id}"))
                    }
                    SessionEntryKind::WireItem { display_hint, wire, .. } => {
                        let role = display_hint
                            .as_ref()
                            .and_then(|h| h.role.clone())
                            .or_else(|| {
                                wire.get("role")
                                    .and_then(Value::as_str)
                                    .map(ToString::to_string)
                            })
                            .unwrap_or_else(|| "wire".to_string());
                        let prev = display_hint
                            .as_ref()
                            .and_then(|h| h.preview.clone())
                            .unwrap_or_default();
                        (role, prev)
                    }
                    SessionEntryKind::Compaction { tokens_before, .. } => {
                        ("compaction".to_string(), format!("from {tokens_before} tok"))
                    }
                    SessionEntryKind::BranchSummary { summary, .. } => (
                        "branch_summary".to_string(),
                        summary.chars().take(80).collect(),
                    ),
                    SessionEntryKind::ModeSwitch { to_preset, .. } => {
                        ("mode_switch".to_string(), to_preset.clone())
                    }
                    SessionEntryKind::ModelSwitch { model_id, .. } => {
                        ("model_switch".to_string(), model_id.clone())
                    }
                    SessionEntryKind::CheckpointRef { checkpoint_id, .. } => {
                        ("checkpoint".to_string(), checkpoint_id.clone())
                    }
                    SessionEntryKind::ExtensionState { extension_id, .. } => {
                        ("extension".to_string(), extension_id.clone())
                    }
                    SessionEntryKind::LeafPointer { target_entry_id } => {
                        ("leaf".to_string(), target_entry_id.clone())
                    }
                };
                TreeNodeSummary {
                    id: e.id.clone(),
                    parent_id: e.parent_id.clone(),
                    turn_id: e.turn_id.clone(),
                    kind_label,
                    preview,
                    is_active_leaf: self.active_leaf_id.as_deref() == Some(e.id.as_str()),
                    is_on_active_path: active_set.contains(e.id.as_str()),
                    child_count: self.children.get(&e.id).map_or(0, Vec::len),
                }
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn supports_branching_summary_compaction_and_disk_reload() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");

        let mut tree = SessionTree::open_or_create(&path, "/repo", "standard").unwrap();
        let u1 = tree
            .append_wire_item(
                Some("t1".into()),
                ProviderKind::OpenAiChat,
                json!({"role": "user", "content": "first question"}),
                None,
            )
            .unwrap();
        let _a1 = tree
            .append_wire_item(
                Some("t1".into()),
                ProviderKind::OpenAiChat,
                json!({"role": "assistant", "content": "attempt A"}),
                None,
            )
            .unwrap();

        // Rewind to u1 and branch with a summary of attempt A
        tree.switch_branch(&u1, Some("Attempt A was rejected.".into()))
            .unwrap();
        let _a2 = tree
            .append_wire_item(
                Some("t2".into()),
                ProviderKind::OpenAiChat,
                json!({"role": "assistant", "content": "attempt B"}),
                None,
            )
            .unwrap();

        let wire = tree.active_wire_items(ProviderKind::OpenAiChat);
        assert_eq!(wire.len(), 3);
        assert_eq!(wire[0]["content"], "first question");
        assert!(wire[1]["content"]
            .as_str()
            .unwrap()
            .contains("Attempt A was rejected"));
        assert_eq!(wire[2]["content"], "attempt B");

        // Reload from disk and verify exact active branch & leaf restoration
        let reloaded = SessionTree::load(&path).unwrap();
        assert_eq!(reloaded.active_leaf_id(), tree.active_leaf_id());
        let reloaded_wire = reloaded.active_wire_items(ProviderKind::OpenAiChat);
        assert_eq!(reloaded_wire, wire);

        // Cross-provider projection into GeminiNative works seamlessly
        let gemini_wire = reloaded.active_wire_items(ProviderKind::GeminiNative);
        assert_eq!(gemini_wire.last().unwrap()["role"], "model");
        assert_eq!(gemini_wire.last().unwrap()["parts"][0]["text"], "attempt B");
    }

    #[test]
    fn compaction_node_bounds_active_wire_window() {
        let mut tree = SessionTree::in_memory("/repo", "standard");
        let _old = tree
            .append_wire_item(
                Some("t1".into()),
                ProviderKind::OpenAiChat,
                json!({"role": "user", "content": "very old context"}),
                None,
            )
            .unwrap();
        let kept = tree
            .append_wire_item(
                Some("t2".into()),
                ProviderKind::OpenAiChat,
                json!({"role": "user", "content": "recent turn"}),
                None,
            )
            .unwrap();
        tree.append(
            Some("t2".into()),
            SessionEntryKind::Compaction {
                summary: "Goal: ship flint-kernel.".into(),
                kept_from_entry_id: Some(kept),
                tokens_before: 120_000,
                archive_ref: None,
            },
        )
        .unwrap();

        let items = tree.active_wire_items(ProviderKind::OpenAiChat);
        assert_eq!(items.len(), 2);
        assert!(items[0]["content"]
            .as_str()
            .unwrap()
            .contains("Goal: ship flint-kernel."));
        assert_eq!(items[1]["content"], "recent turn");
    }
}

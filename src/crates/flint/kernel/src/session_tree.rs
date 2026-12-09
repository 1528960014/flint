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
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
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

/// Optional on older JSONL entries. These facts and the new boundary are committed
/// in one append, so history and the meter can be reconstructed without UI events.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CompactionReceipt {
    pub id: String,
    pub trigger: String,
    pub tokens_after: u64,
    pub context_window: u64,
    pub turn_index: u64,
    pub duration_ms: u64,
    pub summary_source: String,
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        receipt: Option<CompactionReceipt>,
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
    #[error("corrupt session tree at {path:?} line {line} (byte {byte_offset}): {detail}")]
    Corrupt {
        path: PathBuf,
        line: usize,
        byte_offset: u64,
        detail: String,
    },
    #[error("invalid session tree link: {0}")]
    InvalidLink(String),
    #[error("entry not found: {0}")]
    EntryNotFound(EntryId),
}

/// Append-only tree-structured session log with O(1) branch switching.
pub struct SessionTree {
    path: Option<PathBuf>,
    needs_separator: bool,
    // Valid prefix length and the exact incomplete suffix. Reads never repair disk.
    torn_tail: Option<(u64, Vec<u8>)>,
    append_failed: bool,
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
            needs_separator: false,
            torn_tail: None,
            append_failed: false,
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
        if path.try_exists()? {
            return Self::load(&path);
        }
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut tree = Self {
            path: Some(path.clone()),
            needs_separator: false,
            torn_tail: None,
            append_failed: false,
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
        Self::load_impl(path, false)
    }

    /// Lightweight history scan: retain DAG links, receipts and display hints, not
    /// the base64 images and potentially large tool outputs from every past turn.
    pub fn load_history_index(path: impl AsRef<Path>) -> Result<Self, SessionTreeError> {
        Self::load_impl(path.as_ref().to_owned(), true)
    }

    fn load_impl(path: PathBuf, history_only: bool) -> Result<Self, SessionTreeError> {
        let file = fs::File::open(&path)?;
        let reader = BufReader::new(file);

        let mut tree = Self {
            path: Some(path.clone()),
            needs_separator: false,
            torn_tail: None,
            append_failed: false,
            entries: Vec::new(),
            index: HashMap::new(),
            children: HashMap::new(),
            active_leaf_id: None,
        };

        let mut reader = reader;
        let mut line = Vec::new();
        let mut offset = 0u64;
        let mut line_number = 0;
        let mut pointers = HashSet::new();
        loop {
            line.clear();
            let n = reader.read_until(b'\n', &mut line)? as u64;
            if n == 0 {
                break;
            }
            line_number += 1;
            let corrupt = |detail| SessionTreeError::Corrupt {
                path: path.clone(),
                line: line_number,
                byte_offset: offset,
                detail,
            };
            let terminated = line.ends_with(b"\n");
            let mut entry = match serde_json::from_slice::<SessionEntry>(&line) {
                Ok(entry) => entry,
                Err(e) if !terminated && e.is_eof() && !tree.is_empty() => {
                    tree.torn_tail = Some((offset, line));
                    break;
                }
                Err(e) => return Err(corrupt(e.to_string())),
            };
            if tree.index.contains_key(&entry.id) || pointers.contains(&entry.id) {
                return Err(corrupt(format!("duplicate entry id {}", entry.id)));
            }
            tree.validate_links(&entry).map_err(corrupt)?;
            if matches!(entry.kind, SessionEntryKind::LeafPointer { .. }) {
                pointers.insert(entry.id.clone());
            }
            if history_only {
                if let SessionEntryKind::WireItem { wire, .. } = &mut entry.kind { *wire = Value::Null; }
            }
            tree.ingest_entry(entry);
            tree.needs_separator = !terminated;
            offset += n;
        }
        if tree.is_empty() {
            return Err(SessionTreeError::Corrupt {
                path,
                line: 1,
                byte_offset: 0,
                detail: "missing session header".into(),
            });
        }
        Ok(tree)
    }

    // The JSONL is append-only: every parent must already have been committed.
    // This also rules out cycles, without walking the full path on each ordinary append.
    fn validate_links(&self, entry: &SessionEntry) -> Result<(), String> {
        if let SessionEntryKind::LeafPointer { target_entry_id } = &entry.kind {
            if entry.parent_id.is_some() || !self.index.contains_key(target_entry_id) {
                return Err(format!(
                    "invalid leaf pointer {} -> {target_entry_id}",
                    entry.id
                ));
            }
            return Ok(());
        }
        match entry.parent_id.as_deref() {
            None if self.is_empty()
                && matches!(entry.kind, SessionEntryKind::SessionHeader { .. }) =>
            {
                ()
            }
            Some(id) if self.index.contains_key(id) => (),
            _ => {
                return Err(format!(
                    "missing or invalid parent {:?} for {}",
                    entry.parent_id, entry.id
                ))
            }
        }
        if let SessionEntryKind::Compaction {
            kept_from_entry_id: Some(anchor),
            ..
        } = &entry.kind
        {
            let mut parent = entry.parent_id.as_deref();
            let mut checked_boundary = false;
            while let Some(id) = parent {
                let node = self.get(id).expect("validated parent");
                if !checked_boundary {
                    if let SessionEntryKind::Compaction {
                        kept_from_entry_id, ..
                    } = &node.kind
                    {
                        let floor = kept_from_entry_id
                            .as_ref()
                            .map_or(self.index[id] + 1, |id| self.index[id]);
                        if self.index.get(anchor).is_none_or(|i| *i < floor) {
                            return Err(format!(
                                "compaction {} resurrects archived anchor {anchor}",
                                entry.id
                            ));
                        }
                        checked_boundary = true;
                    }
                }
                if id == anchor {
                    return Ok(());
                }
                parent = node.parent_id.as_deref();
            }
            return Err(format!(
                "compaction {} retains non-ancestor {anchor}",
                entry.id
            ));
        }
        Ok(())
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

    fn persist_entry(&mut self, entry: &SessionEntry) -> Result<(), SessionTreeError> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        if self.append_failed {
            return Err(
                std::io::Error::other("previous session append failed; reopen the log").into(),
            );
        }
        if let Some((valid, torn)) = &self.torn_tail {
            let mut file = OpenOptions::new().read(true).write(true).open(path)?;
            if file.metadata()?.len() != valid + torn.len() as u64 {
                return Err(
                    std::io::Error::other("session changed since torn tail was read").into(),
                );
            }
            // Remove only the proven incomplete last record. Appending a newline to it
            // would turn a recoverable crash into permanent middle-of-file corruption.
            file.seek(SeekFrom::Start(*valid))?;
            let mut buf = [0; 8192];
            for chunk in torn.chunks(buf.len()) {
                file.read_exact(&mut buf[..chunk.len()])?;
                if &buf[..chunk.len()] != chunk {
                    return Err(std::io::Error::other("torn session suffix was replaced; reopen the log").into());
                }
            }
            file.set_len(*valid)?;
            self.torn_tail = None;
        }
        let mut file = OpenOptions::new().create(true).append(true).open(path)?;
        let mut line = serde_json::to_vec(entry)?;
        line.push(b'\n');
        self.append_failed = true;
        if self.needs_separator { file.write_all(b"\n")?; }
        file.write_all(&line)?;
        file.flush()?;
        self.append_failed = false;
        self.needs_separator = false;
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
        self.validate_links(&entry)
            .map_err(SessionTreeError::InvalidLink)?;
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
        self.active_leaf_id = Some(target_entry_id.to_string());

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

    /// Iterate committed nodes (including inactive branches) in append order.
    pub fn entries(&self) -> impl Iterator<Item = &SessionEntry> { self.entries.iter() }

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
        while let Some(id) = cursor {
            let entry = self.get(id).expect("validated tree link");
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
        let (summary, start_idx) = Self::projection_boundary(&branch);
        let mut out = Vec::new();
        if let Some(summary) = summary {
            out.push(
                crate::providers::Provider::new(target_provider).user_message(&[
                    serde_json::json!({"type":"input_text","text":format!("{}{summary}{}",
                    crate::compaction::SUMMARY_PREFIX, crate::compaction::SUMMARY_SUFFIX)}),
                ]),
            );
        }
        Self::project_tail(&branch[start_idx..], target_provider, &mut out);
        out
    }

    // Keep receipt preparation and every subsequent replay (including cold
    // recovery) on the same validated branch window.
    fn projection_boundary<'a>(branch: &[&'a SessionEntry]) -> (Option<&'a str>, usize) {
        branch
            .iter()
            .enumerate()
            .rev()
            .find_map(|(i, e)| match &e.kind {
                SessionEntryKind::Compaction {
                    summary,
                    kept_from_entry_id,
                    ..
                } => {
                    let start = kept_from_entry_id.as_ref().map_or(i + 1, |id| {
                        branch[..i]
                            .iter()
                            .position(|entry| &entry.id == id)
                            .expect("validated retained ancestor")
                    });
                    Some((Some(summary.as_str()), start))
                }
                _ => None,
            })
            .unwrap_or((None, 0))
    }

    fn project_tail(branch: &[&SessionEntry], target_provider: ProviderKind, out: &mut Vec<Value>) {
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

        for entry in branch {
            match &entry.kind {
                SessionEntryKind::WireItem { provider, wire, .. } => {
                    if run_provider != Some(*provider) {
                        flush_run(out, &mut run_provider, &mut run_items);
                        run_provider = Some(*provider);
                    }
                    run_items.push(wire.clone());
                }
                SessionEntryKind::BranchSummary { summary, .. } => {
                    flush_run(out, &mut run_provider, &mut run_items);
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
        flush_run(out, &mut run_provider, &mut run_items);
    }

    /// Resolve a cut in the *projected* context to a durable native entry. A model
    /// switch can discard, merge or expand items; never guess from an array index.
    pub fn retained_tail_anchor(&self, target: ProviderKind, kept: &[Value]) -> Option<EntryId> {
        if kept.is_empty() { return None; }
        let branch = self.active_branch();
        let (_, start) = Self::projection_boundary(&branch);
        let sources: Vec<_> = branch[start..].iter().copied().filter(|e| matches!(
            e.kind, SessionEntryKind::WireItem { .. } | SessionEntryKind::BranchSummary { .. }
        )).collect();
        let project = |i: usize| {
            let mut values = Vec::new();
            Self::project_tail(&sources[i..], target, &mut values);
            values
        };
        // Native items are 1:1. For mixed transcripts binary-search by projected
        // length, then verify exact values (including tool ids/signatures).
        let i = if sources.iter().all(|e| !matches!(e.kind, SessionEntryKind::WireItem { provider, .. } if provider != target)) {
            sources.len().checked_sub(kept.len())?
        } else {
            let (mut lo, mut hi) = (0, sources.len());
            while lo < hi {
                let mid = lo + (hi - lo) / 2;
                if project(mid).len() > kept.len() { lo = mid + 1; } else { hi = mid; }
            }
            lo
        };
        (i < sources.len() && project(i) == kept).then(|| sources[i].id.clone())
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
    fn middle_corruption_and_broken_links_are_not_partial_histories() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        let mut tree = SessionTree::open_or_create(&path, "", "standard").unwrap();
        tree.append_wire_item(None, ProviderKind::OpenAiChat, json!({"role":"user"}), None)
            .unwrap();
        let raw = fs::read_to_string(&path).unwrap();
        let (head, entry) = raw.split_once('\n').unwrap();
        let mut orphan: Value = serde_json::from_str(entry).unwrap();
        orphan["parent_id"] = json!("missing");
        let mut ptr = orphan.clone();
        ptr["kind"] = json!("leaf_pointer");
        ptr["target_entry_id"] = json!("missing");
        ptr.as_object_mut().unwrap().remove("parent_id");
        for bad in [
            format!("{{bad\n{entry}"),
            format!("{orphan}\n"),
            format!("{ptr}\n"),
            head.to_owned(),
        ] {
            let contents = format!("{head}\n{bad}");
            fs::write(&path, &contents).unwrap();
            for res in [
                SessionTree::load(&path),
                SessionTree::load_history_index(&path),
            ] {
                assert!(
                    matches!(res, Err(SessionTreeError::Corrupt { line: 2, byte_offset, .. })
                    if byte_offset == head.len() as u64 + 1)
                );
            }
            assert_eq!(fs::read_to_string(&path).unwrap(), contents);
        }
        // A valid unterminated record is not torn; its separator must be supplied on append.
        fs::write(&path, raw.trim_end()).unwrap();
        let mut tree = SessionTree::load(&path).unwrap();
        tree.append_wire_item(
            None,
            ProviderKind::OpenAiChat,
            json!({"role":"assistant"}),
            None,
        )
        .unwrap();
        assert_eq!(SessionTree::load(&path).unwrap().len(), 3);
    }

    #[test]
    fn a_later_receipt_cannot_reintroduce_archived_wire_items() {
        let mut tree = SessionTree::in_memory("/repo", "standard");
        let old = tree
            .append_wire_item(
                None,
                ProviderKind::OpenAiChat,
                json!({"role":"user","content":"old"}),
                None,
            )
            .unwrap();
        let kept = tree
            .append_wire_item(
                None,
                ProviderKind::OpenAiChat,
                json!({"role":"user","content":"keep"}),
                None,
            )
            .unwrap();
        let cut = |anchor| SessionEntryKind::Compaction {
            summary: "checkpoint".into(),
            kept_from_entry_id: Some(anchor),
            tokens_before: 100,
            archive_ref: None,
            receipt: None,
        };
        tree.append(None, cut(kept)).unwrap();
        let active = tree.active_wire_items(ProviderKind::OpenAiChat);
        assert!(matches!(
            tree.append(None, cut(old)),
            Err(SessionTreeError::InvalidLink(_))
        ));
        assert_eq!(tree.active_wire_items(ProviderKind::OpenAiChat), active);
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
                receipt: None,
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

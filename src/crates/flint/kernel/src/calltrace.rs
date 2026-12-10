//! Lossless out-of-band CallTrace (`blobs.jsonl` + `requests.jsonl`).
//!
//! Stored OUTSIDE the session directory (`../trace/<session_id>` or `.<name>.trace`) so the
//! model cannot peek into removed context after editing `transcript.json`.
//!
//! Every unique JSON value is stored once in `blobs.jsonl` keyed by its SHA-256 hash; each
//! request stores a frame plus `(keep, add)` prefix delta against the prior request.
//! [`CallTraceReader::first_divergence`] compares those recorded requests, not estimated
//! token counts. Structural changes and provider cache-read receipts are independent evidence.

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::config::unix_now_secs;
use crate::pricing::TurnUsage;
use crate::transcript::sha256_hex;

pub const TRACE_ITEMS_HOLE: &str = "<items>";

/// Compute the out-of-band trace directory outside `session_root`.
pub fn trace_dir_for_session(session_root: &Path) -> PathBuf {
    let name = session_root
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("session");
    if let Some(parent) = session_root.parent() {
        if parent.file_name().and_then(|s| s.to_str()) == Some("sessions") {
            if let Some(grand) = parent.parent() {
                return grand.join("trace").join(name);
            }
        }
        return parent.join(format!(".{name}.trace"));
    }
    PathBuf::from(format!(".{name}.trace"))
}

/// Apply Anthropic ephemeral cache breakpoints to the last content block of each message index
/// in `points` without mutating the source slice.
pub fn mark_cache_points(items: &[Value], points: &[usize]) -> Vec<Value> {
    let mut out = items.to_vec();
    for &idx in points {
        mark_cache_point(&mut out, idx);
    }
    out
}

fn mark_cache_point(items: &mut [Value], idx: usize) {
    if let Some(last) = cache_control_block(items, idx) {
        last.insert("cache_control".to_string(), json!({ "type": "ephemeral" }));
    }
}

fn cache_control_block(
    items: &mut [Value],
    idx: usize,
) -> Option<&mut serde_json::Map<String, Value>> {
    items
        .get_mut(idx)?
        .get_mut("content")?
        .as_array_mut()?
        .last_mut()?
        .as_object_mut()
}

/// Serialize the outgoing body with ephemeral breakpoints, then restore the unmarked
/// items for the trace delta. Only the affected cache_control values are moved.
pub fn encode_request(
    body: &mut Value,
    items_key: &str,
    points: &[usize],
) -> serde_json::Result<Vec<u8>> {
    let mut undo = Vec::new();
    if !points.is_empty() {
        if let Some(items) = body.get_mut(items_key).and_then(Value::as_array_mut) {
            for &idx in points {
                if let Some(block) = cache_control_block(items, idx) {
                    let previous =
                        block.insert("cache_control".to_string(), json!({ "type": "ephemeral" }));
                    undo.push((idx, previous));
                }
            }
        }
    }
    let encoded = serde_json::to_vec(body);
    if !undo.is_empty() {
        let items = body[items_key]
            .as_array_mut()
            .expect("cache points were applied to an array");
        // Restore in reverse order, including if the same index appeared twice.
        for (idx, previous) in undo.into_iter().rev() {
            let block = cache_control_block(items, idx)
                .expect("inserting cache_control preserves the block");
            if let Some(previous) = previous {
                block.insert("cache_control".to_string(), previous);
            } else {
                block.remove("cache_control");
            }
        }
    }
    encoded
}

/// Append-only content-addressed call tracer.
pub struct CallTrace {
    dir: PathBuf,
    blobs_path: PathBuf,
    requests_path: PathBuf,
    seen: HashSet<String>,
    n: u64,
    last: Vec<String>,
}

impl CallTrace {
    pub fn open(dir: PathBuf) -> std::io::Result<Self> {
        fs::create_dir_all(&dir)?;
        let blobs_path = dir.join("blobs.jsonl");
        let requests_path = dir.join("requests.jsonl");
        let mut seen = HashSet::new();
        if let Ok(file) = fs::File::open(&blobs_path) {
            for line in BufReader::new(file).lines().map_while(Result::ok) {
                if let Some(rest) = line.strip_prefix("{\"h\":\"") {
                    if rest.len() >= 64 {
                        seen.insert(rest[..64].to_string());
                    }
                }
            }
        }
        let mut n = 0u64;
        let mut last: Vec<String> = Vec::new();
        if let Ok(file) = fs::File::open(&requests_path) {
            for line in BufReader::new(file).lines().map_while(Result::ok) {
                let Ok(rec) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if rec.get("kind").and_then(Value::as_str) == Some("request") {
                    n = rec.get("n").and_then(Value::as_u64).unwrap_or(n);
                    let keep = rec.get("keep").and_then(Value::as_u64).unwrap_or(0) as usize;
                    last.truncate(keep.min(last.len()));
                    if let Some(add) = rec.get("add").and_then(Value::as_array) {
                        for h in add.iter().filter_map(Value::as_str) {
                            last.push(h.to_string());
                        }
                    }
                }
            }
        }
        Ok(Self {
            dir,
            blobs_path,
            requests_path,
            seen,
            n,
            last,
        })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn put(&mut self, value: &Value) -> String {
        let text = serde_json::to_string(value).unwrap_or_else(|_| "null".to_string());
        let h = sha256_hex(text.as_bytes());
        if !self.seen.contains(&h) {
            if let Ok(mut f) = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.blobs_path)
            {
                let _ = writeln!(f, "{{\"h\":\"{h}\",\"v\":{text}}}");
            }
            self.seen.insert(h.clone());
        }
        h
    }

    /// Record an outgoing model request (with unmarked items + optional `cache_points`).
    pub fn record_request(
        &mut self,
        body: &Value,
        items_key: &str,
        turn: u64,
        cache_points: Option<&[usize]>,
    ) -> u64 {
        // Legacy callers do not have a serialized body from transport.
        let sent_raw = if let Some(points) = cache_points.filter(|p| !p.is_empty()) {
            let mut sent = body.clone();
            if let Some(obj) = sent.as_object_mut() {
                let items = body
                    .get(items_key)
                    .and_then(Value::as_array)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                obj.insert(
                    items_key.to_string(),
                    Value::Array(mark_cache_points(items, points)),
                );
            }
            serde_json::to_vec(&sent)
        } else {
            serde_json::to_vec(body)
        }
        .unwrap_or_default();
        self.record_encoded_request(
            body,
            items_key,
            turn,
            cache_points.unwrap_or_default(),
            &sent_raw,
        )
    }

    /// Record the exact serialized request that transport will send, while preserving
    /// the unmarked item hashes and the cache-point delta on disk.
    pub fn record_encoded_request(
        &mut self,
        body: &Value,
        items_key: &str,
        turn: u64,
        cache_points: &[usize],
        sent_raw: &[u8],
    ) -> u64 {
        let items = body
            .get(items_key)
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let hashes: Vec<String> = items.iter().map(|it| self.put(it)).collect();
        let mut keep = 0usize;
        while keep < hashes.len().min(self.last.len()) && hashes[keep] == self.last[keep] {
            keep += 1;
        }

        // Never clone the item array just to replace it. Preserve object key order,
        // including when serde_json's preserve_order feature is enabled.
        let frame_hash = if let Some(obj) = body.as_object() {
            let mut frame = serde_json::Map::new();
            for (key, value) in obj {
                let value = if key == items_key {
                    Value::String(TRACE_ITEMS_HOLE.to_string())
                } else {
                    value.clone()
                };
                frame.insert(key.clone(), value);
            }
            if !obj.contains_key(items_key) {
                frame.insert(
                    items_key.to_string(),
                    Value::String(TRACE_ITEMS_HOLE.to_string()),
                );
            }
            self.put(&Value::Object(frame))
        } else {
            self.put(body)
        };

        self.n += 1;
        let mut rec = json!({
            "n": self.n,
            "kind": "request",
            "ts": (unix_now_secs() * 1000.0).round() / 1000.0,
            "turn": turn,
            "frame": frame_hash,
            "key": items_key,
            "keep": keep,
            "add": &hashes[keep..],
            "items": hashes.len(),
            "sha": sha256_hex(sent_raw),
            "bytes": sent_raw.len(),
        });
        if !cache_points.is_empty() {
            rec["cache_points"] = json!(cache_points);
        }
        self.write_record(&rec);
        self.last = hashes;
        self.n
    }

    pub fn record_response(
        &mut self,
        n: u64,
        ok: bool,
        mut fields: serde_json::Map<String, Value>,
    ) {
        if let Some(Value::Array(output)) = fields.get("output").cloned() {
            let hashes: Vec<Value> = output
                .iter()
                .map(|it| Value::String(self.put(it)))
                .collect();
            fields.insert("output".to_string(), Value::Array(hashes));
        }
        fields.insert("n".to_string(), json!(n));
        fields.insert("kind".to_string(), json!("response"));
        fields.insert(
            "ts".to_string(),
            json!((unix_now_secs() * 1000.0).round() / 1000.0),
        );
        fields.insert("ok".to_string(), json!(ok));
        self.write_record(&Value::Object(fields));
    }

    /// Record a successful response with its normalized *provider* usage. Unlike a legacy
    /// `usage.cached_tokens: 0`, the availability bit distinguishes reported zero from omission.
    /// Pass the request number returned at send time (not the turn or most recent request).
    pub fn record_response_with_usage(
        &mut self,
        n: u64,
        usage: &TurnUsage,
        mut fields: serde_json::Map<String, Value>,
    ) {
        fields.insert(
            "usage".into(),
            json!({
                "total_tokens": usage.total_tokens,
                "input_tokens": usage.input_tokens,
                "cached_tokens": usage.cached_tokens,
                "cached_tokens_available": usage.cached_tokens_available,
                "cache_write_tokens": usage.cache_write_tokens,
                "output_tokens": usage.output_tokens,
                "reasoning_tokens": usage.reasoning_tokens,
                "reported_cost_usd": usage.reported_cost_usd,
            }),
        );
        self.record_response(n, true, fields);
    }

    pub fn record_note(
        &mut self,
        n: Option<u64>,
        kind: &str,
        mut fields: serde_json::Map<String, Value>,
    ) {
        fields.insert("n".to_string(), json!(n));
        fields.insert("kind".to_string(), json!(kind));
        fields.insert(
            "ts".to_string(),
            json!((unix_now_secs() * 1000.0).round() / 1000.0),
        );
        self.write_record(&Value::Object(fields));
    }

    pub fn record_edit(&mut self, turn: u64, when: &str, old: &[Value], new: &[Value]) {
        let before: Vec<String> = old.iter().map(|it| self.put(it)).collect();
        let after: Vec<String> = new.iter().map(|it| self.put(it)).collect();
        let in_before: HashSet<&str> = before.iter().map(String::as_str).collect();
        let in_after: HashSet<&str> = after.iter().map(String::as_str).collect();
        let removed: Vec<&String> = before
            .iter()
            .filter(|h| !in_after.contains(h.as_str()))
            .collect();
        let added: Vec<&String> = after
            .iter()
            .filter(|h| !in_before.contains(h.as_str()))
            .collect();
        let mut rec = json!({
            "kind": "edit",
            "ts": (unix_now_secs() * 1000.0).round() / 1000.0,
            "turn": turn,
            "when": when,
            "removed": removed,
            "added": added,
            "after": after,
        });
        if when == "compaction" {
            // Set differences alone lose multiplicity: [A,A,B] -> [S,A,B] removes no
            // unique hash. Retain the exact cut witness, not another copy of the old list.
            let index = before
                .iter()
                .zip(&after)
                .take_while(|(a, b)| a == b)
                .count();
            if let Some(hash) = before.get(index) {
                rec["first_replaced"] = json!({ "index": index, "hash": hash });
            }
        }
        self.write_record(&rec);
    }

    fn write_record(&self, rec: &Value) {
        if let Ok(mut f) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.requests_path)
        {
            if let Ok(line) = serde_json::to_string(rec) {
                let _ = writeln!(f, "{line}");
            }
        }
    }
}

/// Evidence about one response's cached input tokens. A missing trace response says
/// nothing about what the provider reported. In particular, neither absence is a zero.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CachedRead {
    /// No usable receipt (including legacy normalized zero without an availability bit).
    Unknown,
    /// The provider adapter observed that this response did not report cached reads.
    NotReported,
    Reported(u64),
}

impl CachedRead {
    fn from_response(rec: &Value) -> Self {
        if rec["ok"] != true {
            return Self::Unknown;
        }
        let usage = &rec["usage"];
        let count = usage["cached_tokens"].as_u64();
        match (usage.get("cached_tokens_available"), count) {
            (Some(Value::Bool(true)), Some(n)) => Self::Reported(n),
            (Some(Value::Bool(false)), None | Some(0)) => Self::NotReported,
            // Historical writers defaulted an absent counter to zero, never to a positive n.
            (None, Some(n)) if n > 0 => Self::Reported(n),
            _ => Self::Unknown,
        }
    }
}

/// Observed differences, not guesses about the provider's cache key or why a hit was lost.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestChange {
    ModelChanged,
    ToolCatalogChanged,
    SystemDrift,
    Compaction,
    OtherFrame,
    ItemsChanged,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FirstDivergence {
    /// Specific changes can coexist; their order is not a ranking. An empty list means
    /// no observed rewrite of the frame or old item prefix. Appends and changes to the
    /// separately recorded `cache_points` alone are not rewrites.
    pub changes: Vec<RequestChange>,
    /// Zero-based first replaced or removed *old* item. None for append-only or incomparable
    /// item layouts. The frame can diverge independently of the items.
    pub first_changed_item: Option<usize>,
    pub previous_cached_read: CachedRead,
    pub cached_read: CachedRead,
}

impl FirstDivergence {
    /// Measured decrease only: Some(0) for level/increased reads, None if either counter
    /// is unavailable. Even a measured decrease is not proof of cache invalidation.
    pub fn cached_read_drop(&self) -> Option<u64> {
        match (self.previous_cached_read, self.cached_read) {
            (CachedRead::Reported(old), CachedRead::Reported(new)) => Some(old.saturating_sub(new)),
            _ => None,
        }
    }
}

/// Reader that reconstructs exact sent requests and verifies their SHA-256 checksums.
pub struct CallTraceReader {
    pub blobs: HashMap<String, Value>,
    pub requests: HashMap<u64, Value>,
    pub edits: Vec<Value>,
    // Number of edits already on disk at each request. Timestamps/turns need not be unique.
    edit_cursor: HashMap<u64, usize>,
    cached_reads: HashMap<u64, CachedRead>,
}

impl CallTraceReader {
    pub fn open(dir: &Path) -> Self {
        let mut blobs = HashMap::new();
        if let Ok(file) = fs::File::open(dir.join("blobs.jsonl")) {
            for line in BufReader::new(file).lines().map_while(Result::ok) {
                if let Ok(rec) = serde_json::from_str::<Value>(&line) {
                    if let (Some(h), Some(v)) = (rec.get("h").and_then(Value::as_str), rec.get("v"))
                    {
                        blobs.insert(h.to_string(), v.clone());
                    }
                }
            }
        }
        let mut requests = HashMap::new();
        let mut edits = Vec::new();
        let mut edit_cursor = HashMap::new();
        let mut cached_reads = HashMap::new();
        let mut last: Vec<String> = Vec::new();
        if let Ok(file) = fs::File::open(dir.join("requests.jsonl")) {
            for line in BufReader::new(file).lines().map_while(Result::ok) {
                let Ok(mut rec) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                match rec.get("kind").and_then(Value::as_str) {
                    Some("request") => {
                        let keep = rec.get("keep").and_then(Value::as_u64).unwrap_or(0) as usize;
                        last.truncate(keep.min(last.len()));
                        if let Some(add) = rec.get("add").and_then(Value::as_array) {
                            for h in add.iter().filter_map(Value::as_str) {
                                last.push(h.to_string());
                            }
                        }
                        rec["list"] = json!(last);
                        if let Some(n) = rec.get("n").and_then(Value::as_u64) {
                            edit_cursor.insert(n, edits.len());
                            requests.insert(n, rec);
                        }
                    }
                    Some("edit") => edits.push(rec),
                    Some("response") => {
                        if let Some(n) = rec["n"].as_u64() {
                            let read = CachedRead::from_response(&rec);
                            cached_reads
                                .entry(n)
                                .and_modify(|prior| {
                                    if *prior != read {
                                        *prior = CachedRead::Unknown;
                                    }
                                })
                                .or_insert(read);
                        }
                    }
                    _ => {}
                }
            }
        }
        Self {
            blobs,
            requests,
            edits,
            edit_cursor,
            cached_reads,
        }
    }

    /// Read only the receipt for request `n`, never a later response in the same turn.
    pub fn cached_read(&self, n: u64) -> CachedRead {
        self.cached_reads
            .get(&n)
            .copied()
            .unwrap_or(CachedRead::Unknown)
    }

    /// Compare two selected sends in this trace (normally consecutive foreground requests).
    /// The expanded keep/add lists also allow skipping a retry or a maintenance request.
    /// Returns None without two ordered, SHA-verifiable requests. A byte-identical retry or
    /// an ordinary append returns Some with no changes, even if cached reads fell.
    pub fn first_divergence(&self, previous: u64, current: u64) -> Option<FirstDivergence> {
        if previous >= current || !self.verify_sha(previous) || !self.verify_sha(current) {
            return None;
        }
        let old = self.requests.get(&previous)?;
        let new = self.requests.get(&current)?;
        let mut result = FirstDivergence {
            changes: Vec::new(),
            first_changed_item: None,
            previous_cached_read: self.cached_read(previous),
            cached_read: self.cached_read(current),
        };
        if old["sha"] == new["sha"] {
            return Some(result);
        }

        let key = new["key"].as_str()?;
        let before = old["list"].as_array()?;
        let after = new["list"].as_array()?;
        let old_frame = self.blobs.get(old["frame"].as_str()?)?.as_object()?;
        let new_frame = self.blobs.get(new["frame"].as_str()?)?.as_object()?;
        let item = |hash: &Value| self.blobs.get(hash.as_str()?);
        let has_preamble =
            |hs: &[Value]| hs.first().and_then(item).is_some_and(is_instruction_item);
        // Chat and Anthropic *both* use "messages". Moving between an injected system
        // message and a frame-level system slot is a layout change, not evidence that
        // the instructions or the underlying tool catalog changed.
        let chat_preamble =
            key == "messages" && !new_frame.contains_key("system") && has_preamble(after);
        let moved_system_slot = key == "messages"
            && ((old_frame.contains_key("system") && chat_preamble)
                || (new_frame.contains_key("system")
                    && !old_frame.contains_key("system")
                    && has_preamble(before)));
        let same_layout = old["key"].as_str()? == key && !moved_system_slot;
        if old["frame"] != new["frame"] || !same_layout {
            result.changes = frame_changes(old_frame, new_frame, same_layout);
        }
        if !same_layout {
            return Some(result);
        }

        let keep = before.iter().zip(after).take_while(|(a, b)| a == b).count();
        if keep == before.len() {
            return Some(result);
        }
        result.first_changed_item = Some(keep);
        let system_prefix = matches!(key, "messages" | "input")
            && before[..keep]
                .iter()
                .all(|h| item(h).is_some_and(is_instruction_item));
        let system_drift = system_prefix
            && leading_instruction_changed(item(&before[keep]), after.get(keep).and_then(item));
        if system_drift && !result.changes.contains(&RequestChange::SystemDrift) {
            result.changes.push(RequestChange::SystemDrift);
        }
        let edits = self
            .edits
            .get(*self.edit_cursor.get(&previous)?..*self.edit_cursor.get(&current)?)?;
        // Compaction edits describe transcript hashes, not provider-projected bytes. Don't
        // guess when projections don't match, or when more than one edit could be responsible.
        if matches!(edits, [edit] if compaction_matches(edit, &before[keep], after, keep, chat_preamble))
        {
            result.changes.push(RequestChange::Compaction);
        } else if !system_drift {
            result.changes.push(RequestChange::ItemsChanged);
        }
        Some(result)
    }

    pub fn rebuild_body(&self, n: u64) -> Option<Value> {
        let rec = self.requests.get(&n)?;
        let frame_hash = rec.get("frame")?.as_str()?;
        let items_key = rec.get("key")?.as_str()?;
        let mut frame = self.blobs.get(frame_hash)?.clone();
        let list = rec.get("list")?.as_array()?;
        let mut items: Vec<Value> = list
            .iter()
            .map(|h| self.blobs.get(h.as_str()?).cloned())
            .collect::<Option<_>>()?;
        if let Some(points) = rec.get("cache_points").and_then(Value::as_array) {
            for idx in points
                .iter()
                .filter_map(|v| usize::try_from(v.as_u64()?).ok())
            {
                mark_cache_point(&mut items, idx);
            }
        }
        if let Some(obj) = frame.as_object_mut() {
            obj.insert(items_key.to_string(), Value::Array(items));
        }
        Some(frame)
    }

    pub fn verify_sha(&self, n: u64) -> bool {
        let Some(rec) = self.requests.get(&n) else {
            return false;
        };
        let Some(expected) = rec.get("sha").and_then(Value::as_str) else {
            return false;
        };
        let Some(body) = self.rebuild_body(n) else {
            return false;
        };
        let Ok(raw) = serde_json::to_vec(&body) else {
            return false;
        };
        sha256_hex(&raw) == expected
    }
}

fn frame_changes(
    before: &serde_json::Map<String, Value>,
    after: &serde_json::Map<String, Value>,
    same_layout: bool,
) -> Vec<RequestChange> {
    use RequestChange::*;
    let mut changes = Vec::new();
    for key in before
        .keys()
        .chain(after.keys().filter(|k| !before.contains_key(*k)))
    {
        let (a, b) = (before.get(key), after.get(key));
        if a == b {
            continue;
        }
        let change = match key.as_str() {
            // Some providers select the model in the URL. Missing is not a model identity.
            "model"
                if [a, b].iter().all(|v| {
                    v.and_then(Value::as_str)
                        .is_some_and(|s| !s.trim().is_empty())
                }) =>
            {
                ModelChanged
            }
            "tools"
                if same_layout
                    && catalog(a)
                        .zip(catalog(b))
                        .is_some_and(|(a, b)| !same_blocks(a, b)) =>
            {
                ToolCatalogChanged
            }
            "system" | "instructions" | "systemInstruction"
                if same_layout && !same_instruction(a, b) =>
            {
                SystemDrift
            }
            _ => OtherFrame,
        };
        if !changes.contains(&change) {
            changes.push(change);
        }
    }
    // E.g. a change in serialized object-key order, or a different items hole.
    if changes.is_empty() || (!same_layout && !changes.contains(&OtherFrame)) {
        changes.push(OtherFrame);
    }
    changes
}

fn catalog(value: Option<&Value>) -> Option<&[Value]> {
    match value {
        None => Some(&[]),
        Some(v) => v.as_array().map(Vec::as_slice),
    }
}

// Ignore cache annotations on the block itself, never a nested tool schema property.
fn same_blocks(a: &[Value], b: &[Value]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b).all(|(a, b)| {
            let (Some(lhs), Some(rhs)) = (a.as_object(), b.as_object()) else {
                return a == b;
            };
            lhs.iter()
                .all(|(k, v)| k == "cache_control" || rhs.get(k) == Some(v))
                && rhs
                    .keys()
                    .all(|k| k == "cache_control" || lhs.contains_key(k))
        })
}

fn same_instruction(a: Option<&Value>, b: Option<&Value>) -> bool {
    // Chat gateways can wrap the same plain prompt in a single marked text block.
    fn plain(v: Option<&Value>) -> Option<&str> {
        match v {
            None | Some(Value::Null) => Some(""),
            Some(Value::String(s)) => Some(s),
            Some(Value::Array(bs)) => match bs.as_slice() {
                [] => Some(""),
                [block]
                    if block["type"] == "text"
                        && block
                            .as_object()?
                            .keys()
                            .all(|k| matches!(k.as_str(), "type" | "text" | "cache_control")) =>
                {
                    block["text"].as_str()
                }
                _ => None,
            },
            _ => None,
        }
    }
    if let (Some(a), Some(b)) = (plain(a), plain(b)) {
        return a == b;
    }
    match (a, b) {
        (Some(Value::Array(a)), Some(Value::Array(b))) => same_blocks(a, b),
        _ => a == b,
    }
}

fn is_instruction_item(item: &Value) -> bool {
    matches!(item["role"].as_str(), Some("system" | "developer"))
}

fn leading_instruction_changed(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (
        a.filter(|v| is_instruction_item(v)),
        b.filter(|v| is_instruction_item(v)),
    ) {
        (Some(a), Some(b)) => {
            a["role"] != b["role"] || !same_instruction(a.get("content"), b.get("content"))
        }
        (None, None) => false,
        _ => true,
    }
}

fn compaction_matches(
    edit: &Value,
    replaced: &Value,
    new: &[Value],
    index: usize,
    chat_preamble: bool,
) -> bool {
    if edit["when"] != "compaction" {
        return false;
    }
    let Some(after) = edit["after"].as_array() else {
        return false;
    };
    // OpenAI Chat prepends the system message to the transcript. Allow subsequent appends,
    // but require the first fork to land in (or at the cut end of) the recorded replacement.
    let matches = |offset: usize| {
        let Some(cut) = index.checked_sub(offset) else {
            return false;
        };
        let witnessed = match edit.get("first_replaced") {
            Some(w) => w["index"].as_u64() == Some(cut as u64) && &w["hash"] == replaced,
            // Legacy edits didn't record the cut. Require actual removed-hash evidence.
            None => edit["removed"]
                .as_array()
                .is_some_and(|hs| hs.contains(replaced)),
        };
        witnessed
            && cut <= after.len()
            && new[offset..].starts_with(after)
            && (!after.is_empty() || new.len() == offset)
    };
    matches(0) || (chat_preamble && matches(1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn historical_receipts_and_edits_do_not_need_new_fields() {
        // Old normalized response rows are not raw provider payloads. A missing flag and
        // positive counter is usable evidence; a missing flag and default zero is not.
        for (row, expected) in [
            (
                r#"{"kind":"response","n":1,"ok":true,"usage":{"cached_tokens":17}}"#,
                CachedRead::Reported(17),
            ),
            (
                r#"{"kind":"response","n":2,"ok":true,"usage":{"cached_tokens":0}}"#,
                CachedRead::Unknown,
            ),
            (
                r#"{"kind":"response","n":3,"ok":false,"status":429}"#,
                CachedRead::Unknown,
            ),
        ] {
            let rec = serde_json::from_str(row).unwrap();
            assert_eq!(CachedRead::from_response(&rec), expected);
        }
        let edit = json!({"when":"compaction", "removed":["old"], "added":["summary"], "after":["summary"]});
        let sent = [json!("system"), json!("summary"), json!("appended")];
        assert!(compaction_matches(&edit, &json!("old"), &sent, 1, true));
        assert!(!compaction_matches(
            &edit,
            &json!("unrelated"),
            &sent,
            1,
            true
        ));
        assert!(!compaction_matches(&edit, &json!("old"), &sent, 1, false));
    }

    #[test]
    fn duplicate_item_cut_and_missing_receipt_remain_independent() {
        let tmp = tempfile::tempdir().unwrap();
        let mut trace = CallTrace::open(tmp.path().into()).unwrap();
        let a = json!({"role":"user","content":"repeated"});
        let s = json!({"role":"user","content":"summary"});
        let old = json!({"input":[a, a]});
        let new = json!({"input":[s, a]});
        let n = trace.record_request(&old, "input", 1, None);
        trace.record_edit(
            1,
            "compaction",
            old["input"].as_array().unwrap(),
            new["input"].as_array().unwrap(),
        );
        let m = trace.record_request(&new, "input", 1, None);
        trace.record_response_with_usage(m, &TurnUsage::default(), Default::default());
        trace.record_response_with_usage(
            n,
            &TurnUsage {
                cached_tokens_available: true,
                cached_tokens: 42,
                ..Default::default()
            },
            Default::default(),
        );

        let reader = CallTraceReader::open(tmp.path());
        let fork = reader.first_divergence(n, m).unwrap();
        assert_eq!(fork.first_changed_item, Some(0));
        assert_eq!(fork.changes, [RequestChange::Compaction]);
        assert_eq!(fork.previous_cached_read, CachedRead::Reported(42));
        assert_eq!(fork.cached_read, CachedRead::NotReported);
        assert_eq!(fork.cached_read_drop(), None);
    }

    #[test]
    fn request_encoding_restores_cache_control_and_ignores_invalid_points() {
        let mut body = json!({
            "messages": [
                {"content": [{"type": "text", "text": "你好", "cache_control": {"ttl": "1h"}}]},
                {"content": [{"type": "text", "text": "two"}]},
                {"content": [null]},
                {"content": []},
            ],
            "model": "fixture",
        });
        let original = serde_json::to_vec(&body).unwrap();
        let points = [0, 1, 0, 2, 3, 100];
        let mut expected = body.clone();
        expected["messages"] = Value::Array(mark_cache_points(
            body["messages"].as_array().unwrap(),
            &points,
        ));
        let encoded = encode_request(&mut body, "messages", &points).unwrap();
        assert_eq!(encoded, serde_json::to_vec(&expected).unwrap());
        assert_eq!(serde_json::to_vec(&body).unwrap(), original);
    }

    #[test]
    fn records_prefix_deltas_and_rebuilds_exact_sha() {
        let tmp = tempfile::tempdir().unwrap();
        let mut trace = CallTrace::open(tmp.path().join("trace")).unwrap();
        let b1 = json!({
            "model": "claude-opus-5",
            "messages": [
                {"role": "user", "content": [{"type": "text", "text": "hi"}]}
            ]
        });
        let n1 = trace.record_request(&b1, "messages", 1, None);
        assert_eq!(n1, 1);

        let b2 = json!({
            "model": "claude-opus-5",
            "messages": [
                {"role": "user", "content": [{"type": "text", "text": "hi"}]},
                {"role": "assistant", "content": [{"type": "text", "text": "yo"}]},
                {"role": "user", "content": [{"type": "text", "text": "next"}]}
            ]
        });
        let n2 = trace.record_request(&b2, "messages", 2, Some(&[0]));
        assert_eq!(n2, 2);

        let reader = CallTraceReader::open(&tmp.path().join("trace"));
        assert!(reader.verify_sha(1));
        assert!(reader.verify_sha(2));
        let rebuilt = reader.rebuild_body(2).unwrap();
        assert_eq!(
            rebuilt["messages"][0]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
    }

    #[test]
    fn encoded_request_large_payload_rebuilds_byte_for_byte_with_cache_points() {
        let tmp = tempfile::tempdir().unwrap();
        let mut trace = CallTrace::open(tmp.path().join("trace")).unwrap();
        let big = "自由手上下文测试-line\n".repeat(16 * 1024);
        let mut body1 = json!({
            "model": "claude-opus-5",
            "stream": true,
            "messages": [
                {"role": "user", "content": [{"type": "text", "text": big.clone()}]}
            ]
        });
        let raw1 = encode_request(&mut body1, "messages", &[]).unwrap();
        let n1 = trace.record_encoded_request(&body1, "messages", 1, &[], &raw1);

        let mut body2 = json!({
            "model": "claude-opus-5",
            "stream": true,
            "messages": [
                {"role": "user", "content": [{"type": "text", "text": big}]},
                {"role": "assistant", "content": [{"type": "text", "text": "ack"}]},
                {"role": "user", "content": [{"type": "text", "text": "next"}]}
            ]
        });
        let raw2 = encode_request(&mut body2, "messages", &[0, 2]).unwrap();
        let n2 = trace.record_encoded_request(&body2, "messages", 2, &[0, 2], &raw2);

        let reader = CallTraceReader::open(&tmp.path().join("trace"));
        assert!(reader.verify_sha(n1));
        assert!(reader.verify_sha(n2));
        assert_eq!(
            serde_json::to_vec(&reader.rebuild_body(n1).unwrap()).unwrap(),
            raw1
        );
        assert_eq!(
            serde_json::to_vec(&reader.rebuild_body(n2).unwrap()).unwrap(),
            raw2
        );
    }
}

//! Lossless out-of-band CallTrace (`blobs.jsonl` + `requests.jsonl`).
//!
//! Stored OUTSIDE the session directory (`../trace/<session_id>` or `.<name>.trace`) so the
//! model cannot peek into removed context after editing `transcript.json`.
//!
//! Every unique JSON value is stored once in `blobs.jsonl` keyed by its SHA-256 hash; each
//! request stores a frame plus `(keep, add)` prefix delta against the prior request.

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::config::unix_now_secs;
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
        if let Some(last) = cache_control_block(&mut out, idx) {
            last.insert("cache_control".to_string(), json!({ "type": "ephemeral" }));
        }
    }
    out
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
pub(crate) fn encode_request(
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
    pub(crate) fn record_encoded_request(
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

    pub fn record_response(&mut self, n: u64, ok: bool, mut fields: serde_json::Map<String, Value>) {
        if let Some(Value::Array(output)) = fields.get("output").cloned() {
            let hashes: Vec<Value> = output.iter().map(|it| Value::String(self.put(it))).collect();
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

    pub fn record_note(&mut self, n: Option<u64>, kind: &str, mut fields: serde_json::Map<String, Value>) {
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
        self.write_record(&json!({
            "kind": "edit",
            "ts": (unix_now_secs() * 1000.0).round() / 1000.0,
            "turn": turn,
            "when": when,
            "removed": removed,
            "added": added,
            "after": after,
        }));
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

/// Reader that reconstructs exact sent requests and verifies their SHA-256 checksums.
pub struct CallTraceReader {
    pub blobs: HashMap<String, Value>,
    pub requests: HashMap<u64, Value>,
    pub edits: Vec<Value>,
}

impl CallTraceReader {
    pub fn open(dir: &Path) -> Self {
        let mut blobs = HashMap::new();
        if let Ok(file) = fs::File::open(dir.join("blobs.jsonl")) {
            for line in BufReader::new(file).lines().map_while(Result::ok) {
                if let Ok(rec) = serde_json::from_str::<Value>(&line) {
                    if let (Some(h), Some(v)) =
                        (rec.get("h").and_then(Value::as_str), rec.get("v"))
                    {
                        blobs.insert(h.to_string(), v.clone());
                    }
                }
            }
        }
        let mut requests = HashMap::new();
        let mut edits = Vec::new();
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
                            requests.insert(n, rec);
                        }
                    }
                    Some("edit") => edits.push(rec),
                    _ => {}
                }
            }
        }
        Self {
            blobs,
            requests,
            edits,
        }
    }

    pub fn rebuild_body(&self, n: u64) -> Option<Value> {
        let rec = self.requests.get(&n)?;
        let frame_hash = rec.get("frame")?.as_str()?;
        let items_key = rec.get("key")?.as_str()?;
        let mut frame = self.blobs.get(frame_hash)?.clone();
        let list = rec.get("list")?.as_array()?;
        let items: Vec<Value> = list
            .iter()
            .filter_map(|h| h.as_str().and_then(|s| self.blobs.get(s)).cloned())
            .collect();
        let points: Vec<usize> = rec
            .get("cache_points")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_u64().map(|u| u as usize))
                    .collect()
            })
            .unwrap_or_default();
        if let Some(obj) = frame.as_object_mut() {
            obj.insert(
                items_key.to_string(),
                Value::Array(mark_cache_points(&items, &points)),
            );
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

#[cfg(test)]
mod tests {
    use super::*;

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

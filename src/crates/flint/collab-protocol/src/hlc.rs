use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::fmt;
use std::str::FromStr;

use chrono::Utc;
use serde::{Deserialize, Serialize};

use crate::error::{CollabProtocolError, CollabProtocolResult};

/// Hybrid Logical Clock timestamp (`<13-digit-ms>:<4-hex-logical>:<node_short>`).
///
/// Guarantees strict monotonic total ordering across distributed hosts even under
/// modest wall-clock skew.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct HlcTimestamp {
    pub physical_ms: u64,
    pub logical: u16,
    pub node_id: String,
}

impl HlcTimestamp {
    pub fn new(physical_ms: u64, logical: u16, node_id: impl Into<String>) -> Self {
        Self {
            physical_ms,
            logical,
            node_id: sanitize_node_tag(&node_id.into()),
        }
    }

    /// Canonical lexicographically sortable string encoding (`%013u:%04x:%s`).
    pub fn to_canonical_string(&self) -> String {
        format!(
            "{:013}:{:04x}:{}",
            self.physical_ms, self.logical, self.node_id
        )
    }

    /// Parse canonical `<ms>:<hex-logical>:<node>` encoding.
    pub fn parse(raw: &str) -> CollabProtocolResult<Self> {
        let mut parts = raw.splitn(3, ':');
        let ms_str = parts
            .next()
            .ok_or_else(|| CollabProtocolError::InvalidHlc(raw.to_string()))?;
        let logical_str = parts
            .next()
            .ok_or_else(|| CollabProtocolError::InvalidHlc(raw.to_string()))?;
        let node_str = parts
            .next()
            .ok_or_else(|| CollabProtocolError::InvalidHlc(raw.to_string()))?;
        if node_str.is_empty() {
            return Err(CollabProtocolError::InvalidHlc(raw.to_string()));
        }
        let physical_ms = ms_str
            .parse::<u64>()
            .map_err(|_| CollabProtocolError::InvalidHlc(raw.to_string()))?;
        let logical = u16::from_str_radix(logical_str, 16)
            .map_err(|_| CollabProtocolError::InvalidHlc(raw.to_string()))?;
        Ok(Self {
            physical_ms,
            logical,
            node_id: node_str.to_string(),
        })
    }
}

impl Ord for HlcTimestamp {
    fn cmp(&self, other: &Self) -> Ordering {
        self.physical_ms
            .cmp(&other.physical_ms)
            .then_with(|| self.logical.cmp(&other.logical))
            .then_with(|| self.node_id.cmp(&other.node_id))
    }
}

impl PartialOrd for HlcTimestamp {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl fmt::Display for HlcTimestamp {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_canonical_string())
    }
}

impl FromStr for HlcTimestamp {
    type Err = CollabProtocolError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

/// Mutable per-host Hybrid Logical Clock generator.
#[derive(Debug, Clone)]
pub struct HlcClock {
    node_id: String,
    last_physical_ms: u64,
    last_logical: u16,
}

impl HlcClock {
    pub fn new(device_id: &str) -> Self {
        Self {
            node_id: sanitize_node_tag(device_id),
            last_physical_ms: 0,
            last_logical: 0,
        }
    }

    /// Generate the next strictly increasing local HLC timestamp using system time.
    pub fn tick(&mut self) -> HlcTimestamp {
        let now_ms = Utc::now().timestamp_millis().max(0) as u64;
        self.tick_at(now_ms)
    }

    /// Generate the next HLC timestamp given an explicit physical wall-clock `now_ms`.
    pub fn tick_at(&mut self, now_ms: u64) -> HlcTimestamp {
        if now_ms > self.last_physical_ms {
            self.last_physical_ms = now_ms;
            self.last_logical = 0;
        } else {
            self.last_logical = self.last_logical.saturating_add(1);
        }
        HlcTimestamp {
            physical_ms: self.last_physical_ms,
            logical: self.last_logical,
            node_id: self.node_id.clone(),
        }
    }

    /// Observe a remote timestamp and advance the local clock so future events
    /// are causally ordered after `remote`.
    pub fn observe(&mut self, remote: &HlcTimestamp) -> HlcTimestamp {
        let now_ms = Utc::now().timestamp_millis().max(0) as u64;
        self.observe_at(remote, now_ms)
    }

    /// Observe a remote timestamp with an explicit `now_ms` wall clock.
    pub fn observe_at(&mut self, remote: &HlcTimestamp, now_ms: u64) -> HlcTimestamp {
        let max_ms = now_ms.max(self.last_physical_ms).max(remote.physical_ms);
        if max_ms == self.last_physical_ms && max_ms == remote.physical_ms {
            self.last_logical = self.last_logical.max(remote.logical).saturating_add(1);
        } else if max_ms == self.last_physical_ms {
            self.last_logical = self.last_logical.saturating_add(1);
        } else if max_ms == remote.physical_ms {
            self.last_physical_ms = max_ms;
            self.last_logical = remote.logical.saturating_add(1);
        } else {
            self.last_physical_ms = max_ms;
            self.last_logical = 0;
        }
        HlcTimestamp {
            physical_ms: self.last_physical_ms,
            logical: self.last_logical,
            node_id: self.node_id.clone(),
        }
    }
}

fn sanitize_node_tag(raw: &str) -> String {
    let tag: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(8)
        .collect();
    if tag.is_empty() {
        "node".to_string()
    } else {
        tag
    }
}

/// Gap-free causal version vector tracking BOTH:
/// - `cursors`: the contiguous confirmed watermark `k` per `sender_device_id` (meaning every
///   sequence `1..=k` has been persisted locally), AND
/// - `received_above`: sorted out-of-order sequences received strictly above `k` (P1-06).
///
/// Receiving `{1, 3}` advances `cursors[sender] = 1` and records `received_above[sender] = [3]`,
/// so `is_missing(sender, 2)` remains `true` until `2` arrives (at which point `cursors[sender]`
/// advances atomically to `3` and `received_above[sender]` drains).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncVector {
    /// Contiguous confirmed watermark per sender (`1..=k` all present).
    #[serde(default)]
    pub cursors: BTreeMap<String, u64>,
    /// Sorted, deduplicated sequences received above the contiguous watermark (gaps exist below).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub received_above: BTreeMap<String, Vec<u64>>,
}

impl SyncVector {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record that a single sequence number `sender_seq` from `sender_device_id` is present locally.
    pub fn observe(&mut self, sender_device_id: impl Into<String>, sender_seq: u64) {
        if sender_seq == 0 {
            return;
        }
        let key = sender_device_id.into();
        let watermark = self.cursors.entry(key.clone()).or_insert(0);
        if sender_seq <= *watermark {
            return;
        }
        if sender_seq == *watermark + 1 {
            *watermark = sender_seq;
            if let Some(above) = self.received_above.get_mut(&key) {
                let mut consumed = 0usize;
                for &s in above.iter() {
                    if s == *watermark + 1 {
                        *watermark = s;
                        consumed += 1;
                    } else if s <= *watermark {
                        consumed += 1;
                    } else {
                        break;
                    }
                }
                if consumed > 0 {
                    above.drain(0..consumed);
                }
                if above.is_empty() {
                    self.received_above.remove(&key);
                }
            }
        } else {
            let above = self.received_above.entry(key).or_default();
            if above.len() < 1024 {
                if let Err(pos) = above.binary_search(&sender_seq) {
                    above.insert(pos, sender_seq);
                }
            }
        }
    }

    /// Highest contiguous sequence observed for a given sender (0 if never seen or seq 1 missing).
    pub fn seq_for(&self, sender_device_id: &str) -> u64 {
        self.cursors.get(sender_device_id).copied().unwrap_or(0)
    }

    /// Highest sequence seen for a given sender including out-of-order entries above gaps.
    pub fn highest_seen_for(&self, sender_device_id: &str) -> u64 {
        let wm = self.seq_for(sender_device_id);
        self.received_above
            .get(sender_device_id)
            .and_then(|v| v.last().copied())
            .map_or(wm, |hi| hi.max(wm))
    }

    /// Merge another gap-free vector into `self`.
    pub fn merge(&mut self, other: &SyncVector) {
        for (sender, &other_wm) in &other.cursors {
            let cur_wm = self.cursors.entry(sender.clone()).or_insert(0);
            if other_wm > *cur_wm {
                *cur_wm = other_wm;
                if let Some(above) = self.received_above.get_mut(sender) {
                    above.retain(|&s| s > *cur_wm);
                    let mut consumed = 0usize;
                    for &s in above.iter() {
                        if s == *cur_wm + 1 {
                            *cur_wm = s;
                            consumed += 1;
                        } else {
                            break;
                        }
                    }
                    if consumed > 0 {
                        above.drain(0..consumed);
                    }
                    if above.is_empty() {
                        self.received_above.remove(sender);
                    }
                }
            }
        }
        for (sender, seqs) in &other.received_above {
            for &s in seqs {
                self.observe(sender.clone(), s);
            }
        }
    }

    /// Return true if `(sender_device_id, sender_seq)` is missing from this vector (including gaps!).
    pub fn is_missing(&self, sender_device_id: &str, sender_seq: u64) -> bool {
        if sender_seq == 0 {
            return false;
        }
        if sender_seq <= self.seq_for(sender_device_id) {
            return false;
        }
        !self
            .received_above
            .get(sender_device_id)
            .is_some_and(|v| v.binary_search(&sender_seq).is_ok())
    }
}

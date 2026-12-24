//! Read-only discovery and batching of persisted session turns. Neither the
//! session index nor the cached turn count is a transcript or a watermark.

use super::{MaintenanceWorkspace, SessionDigestCursor};
use crate::{MemoryError, MemoryResult};
use serde::{de::DeserializeOwned, Deserialize};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::BufReader;
use std::path::{Path, PathBuf};

const MIN_IDLE_MS: u64 = 3 * 60 * 1_000;
const STALE_INPROGRESS_IDLE_MS: u64 = 60 * 60 * 1_000;
const MAX_IDLE_MS: u64 = 7 * 24 * 60 * 60 * 1_000;
const MAX_TURNS: usize = 6;
const MAX_CHARS: usize = 6_000;

const TERMINAL_NON_COMPLETED_STATUSES: &[&str] = &[
    "cancelled",
    "canceled",
    "error",
    "failed",
    "interrupted",
    "aborted",
];
const TERMINAL_LAST_TURN_STATUSES: &[&str] = &[
    "completed",
    "error",
    "failed",
    "cancelled",
    "canceled",
    "interrupted",
    "aborted",
];
const ZOMBIE_NON_TERMINAL_STATUSES: &[&str] = &[
    "inprogress",
    "in_progress",
    "running",
    "streaming",
    "pending",
    "queued",
    "started",
];

#[derive(Debug)]
pub(super) struct Candidate {
    pub workspace: usize,
    pub session_id: String,
    pub session_dir: PathBuf,
    pub after_turn_index: Option<usize>,
    // Freeze only the already-discovered tail. The next session/tick may not
    // run until after the seven-day cutoff.
    pub through: Option<usize>,
    activity_ms: u64,
    pub idle_ms: u64,
    /// True only when `metadata.lastTurn.status` explicitly names a known
    /// terminal status (`completed`, `cancelled`, `failed`, etc.).
    pub has_terminal_last_turn: bool,
    /// High-frequency delegated child sessions (`flint-delegation-*` /
    /// `subagent-*`) digest strictly after user main sessions, under a quota.
    pub delegated: bool,
}

#[derive(Debug, Default)]
pub(super) struct ScanOutcome {
    pub candidates: Vec<Candidate>,
    /// Sessions confirmed in scanned buckets to be permanently ineligible
    /// (missing/corrupt metadata, excluded policy) or to have no remaining
    /// unread turns, so stale `pending_through_turn_index` watermarks can be
    /// pruned without affecting offline workspaces.
    pub prune_pending: HashSet<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Metadata {
    #[serde(alias = "session_id")]
    session_id: String,
    #[serde(alias = "last_active_at")]
    last_active_at: Option<u64>,
    #[serde(alias = "last_finished_at")]
    last_finished_at: Option<u64>,
    #[serde(alias = "last_turn")]
    last_turn: Option<Status>,
    #[serde(flatten)]
    policy: Policy,
    #[serde(alias = "custom_metadata")]
    custom_metadata: Option<Policy>,
}

#[derive(Deserialize)]
struct Status {
    status: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Policy {
    hidden: Option<bool>,
    #[serde(alias = "is_subagent")]
    is_subagent: Option<bool>,
    #[serde(alias = "session_kind", alias = "kind")]
    session_kind: Option<String>,
    #[serde(alias = "session_relationship", alias = "sessionRelationship")]
    relationship: Option<Relationship>,
    #[serde(alias = "memory_mode")]
    memory_mode: Option<String>,
}

#[derive(Deserialize)]
struct Relationship {
    kind: Option<String>,
}

fn one_of(value: Option<&str>, options: &[&str]) -> bool {
    value.is_some_and(|s| options.iter().any(|v| s.trim().eq_ignore_ascii_case(v)))
}

impl Policy {
    fn excluded(&self) -> bool {
        self.hidden == Some(true)
            || self.is_subagent == Some(true)
            || one_of(
                self.session_kind.as_deref(),
                &["subagent", "ephemeral_child", "ephemeralChild"],
            )
            || one_of(
                self.relationship.as_ref().and_then(|r| r.kind.as_deref()),
                &["subagent"],
            )
            || one_of(
                self.memory_mode.as_deref(),
                &["disabled", "off", "none", "polluted"],
            )
    }

    /// A delegated (not hidden) session: still digestible, but strictly
    /// lower priority than the user's own conversations.
    fn delegated(&self) -> bool {
        one_of(
            self.session_kind.as_deref(),
            &["delegation", "delegated", "delegationChild", "delegation_child"],
        ) || one_of(
            self.relationship.as_ref().and_then(|r| r.kind.as_deref()),
            &["delegation", "delegated"],
        )
    }
}

// Delegated child sessions are produced far more frequently than user main
// sessions. Their session id prefixes are stable allocator artifacts, so the
// id alone is trusted evidence even when metadata labels are absent.
fn delegated_session(name: &str, meta: &Metadata) -> bool {
    name.starts_with("flint-delegation-") || name.starts_with("subagent-") || meta.policy.delegated()
}

// Do not follow directory links or special files into another session. On
// Windows a junction is a reparse point but not necessarily a Rust symlink.
fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

fn plain_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| !is_link(&m) && m.is_dir())
}

fn plain_dir_tree(path: &Path) -> bool {
    path.ancestors()
        .take_while(|p| !p.as_os_str().is_empty())
        .all(plain_dir)
}

fn read_json<T: DeserializeOwned>(path: &Path) -> MemoryResult<T> {
    let meta = fs::symlink_metadata(path).map_err(|e| MemoryError::io("inspect", path, e))?;
    if is_link(&meta) || !meta.is_file() {
        return Err(MemoryError::InvalidEntry(format!(
            "Not a regular file: {path:?}"
        )));
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options
        .open(path)
        .map_err(|e| MemoryError::io("open", path, e))?;
    let meta = file
        .metadata()
        .map_err(|e| MemoryError::io("inspect", path, e))?;
    if is_link(&meta) || !meta.is_file() {
        return Err(MemoryError::InvalidEntry(format!(
            "Not a regular file: {path:?}"
        )));
    }
    serde_json::from_reader(BufReader::new(file)).map_err(|e| {
        // A deserialization error can quote private message content.
        MemoryError::InvalidEntry(format!(
            "Invalid session data at {path:?}:{}:{}",
            e.line(),
            e.column()
        ))
    })
}

enum SessionEligibility {
    Eligible(Metadata),
    /// Session metadata exists and is not excluded, but its latest turn is
    /// still running / non-terminal; leave any existing pending cursor intact.
    Busy,
    /// Session is confirmed hidden, subagent, opted out, or has no `metadata.json`.
    Excluded,
    /// Transient I/O (e.g. Windows sharing violation) or half-written JSON;
    /// never prune its `pending_through_turn_index`.
    TransientError,
}

fn classify_metadata(dir: &Path) -> SessionEligibility {
    let Some(name) = dir.file_name().and_then(|n| n.to_str()) else {
        return SessionEligibility::Excluded;
    };
    // A legacy child may lack labels; the current native allocator uses
    // flint-subagent-<32 lowercase hex>. A user's delegation title or a plain
    // parentSessionId is not evidence of a hidden child.
    let kernel_child = name.strip_prefix("flint-subagent-").is_some_and(|s| {
        s.len() == 32
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    });
    if kernel_child || name.starts_with("sub_") || name.starts_with('.') {
        return SessionEligibility::Excluded;
    }
    let meta_path = dir.join("metadata.json");
    let m: Metadata = match read_json(&meta_path) {
        Ok(m) => m,
        Err(MemoryError::Io { source, .. }) if source.kind() == std::io::ErrorKind::NotFound => {
            return SessionEligibility::Excluded;
        }
        Err(_) => return SessionEligibility::TransientError,
    };
    if m.session_id != name
        || m.policy.excluded()
        || m.custom_metadata.as_ref().is_some_and(Policy::excluded)
    {
        return SessionEligibility::Excluded;
    }
    if m.last_turn
        .as_ref()
        .and_then(|t| t.status.as_deref())
        .is_some_and(|s| !one_of(Some(s), TERMINAL_LAST_TURN_STATUSES))
    {
        return SessionEligibility::Busy;
    }
    SessionEligibility::Eligible(m)
}

fn eligible_metadata(dir: &Path) -> Option<Metadata> {
    match classify_metadata(dir) {
        SessionEligibility::Eligible(m) => Some(m),
        SessionEligibility::Busy
        | SessionEligibility::Excluded
        | SessionEligibility::TransientError => None,
    }
}

fn activity(m: &Metadata) -> u64 {
    m.last_active_at
        .unwrap_or(0)
        .max(m.last_finished_at.unwrap_or(0))
}

// A queued call or slow model may span a new turn, an opt-out or deletion.
// Never save a result for a session that is no longer the one we selected.
pub(super) fn unchanged(c: &Candidate) -> bool {
    plain_dir_tree(&c.session_dir)
        && eligible_metadata(&c.session_dir)
            .is_some_and(|m| m.session_id == c.session_id && activity(&m) == c.activity_ms)
}

fn turn_number(name: &str) -> Option<usize> {
    let number = name.strip_prefix("turn-")?.strip_suffix(".json")?;
    if number.bytes().all(|b| b.is_ascii_digit()) {
        number.parse().ok()
    } else {
        None
    }
}

// Keep numbered entries even if they are links or unreadable: dropping one
// from the listing could let a later index advance the cursor across it.
fn pending_turns(
    dir: &Path,
    after: Option<usize>,
) -> MemoryResult<impl Iterator<Item = MemoryResult<(usize, PathBuf)>> + '_> {
    let entries = fs::read_dir(dir).map_err(|e| MemoryError::io("list turns in", dir, e))?;
    Ok(entries.filter_map(move |entry| match entry {
        Ok(entry) => {
            let index = entry.file_name().to_str().and_then(turn_number)?;
            after
                .is_none_or(|done| index > done)
                .then(|| Ok((index, entry.path())))
        }
        Err(e) => Some(Err(MemoryError::io("list turns in", dir, e))),
    }))
}

pub(super) fn candidates(
    workspaces: &[MaintenanceWorkspace],
    cursors: &HashMap<String, SessionDigestCursor>,
    now_ms: u64,
) -> MemoryResult<ScanOutcome> {
    let mut found = Vec::new();
    let mut keep_pending = HashSet::new();
    let mut prune_pending = HashSet::new();
    for (workspace, ws) in workspaces.iter().enumerate() {
        if !plain_dir(&ws.sessions_dir) {
            continue;
        }
        // Resolve trusted host ancestors (e.g. a relocated product home). The
        // bucket itself, each session, turns directory and file must be plain.
        let bucket = fs::canonicalize(&ws.sessions_dir)
            .map_err(|e| MemoryError::io("resolve session bucket", &ws.sessions_dir, e))?;
        let Ok(entries) = fs::read_dir(&bucket) else {
            continue;
        };
        for entry in entries.flatten() {
            let session_dir = entry.path();
            if !plain_dir(&session_dir) {
                continue;
            }
            let dir_name = session_dir
                .file_name()
                .and_then(|n| n.to_str())
                .map(str::to_owned);
            let meta = match classify_metadata(&session_dir) {
                SessionEligibility::Eligible(m) => m,
                SessionEligibility::Busy | SessionEligibility::TransientError => {
                    if let Some(name) = dir_name {
                        keep_pending.insert(name);
                    }
                    continue;
                }
                SessionEligibility::Excluded => {
                    if let Some(name) = dir_name {
                        prune_pending.insert(name);
                    }
                    continue;
                }
            };
            let activity = activity(&meta);
            let idle = now_ms.saturating_sub(activity);
            if activity == 0 || idle < MIN_IDLE_MS {
                keep_pending.insert(meta.session_id);
                continue;
            }
            let cursor = cursors.get(&meta.session_id);
            let horizon = if idle > MAX_IDLE_MS {
                let Some(through) = cursor.and_then(|c| c.pending_through_turn_index) else {
                    continue;
                };
                Some(through)
            } else {
                None
            };
            let after_turn_index = cursor.and_then(|c| c.last_digested_turn_index);
            let delegated = delegated_session(&meta.session_id, &meta);
            let has_terminal_last_turn = meta
                .last_turn
                .as_ref()
                .and_then(|t| t.status.as_deref())
                .is_some_and(|s| one_of(Some(s), TERMINAL_LAST_TURN_STATUSES));
            let turns = session_dir.join("turns");
            match fs::symlink_metadata(&turns) {
                Ok(m) if !is_link(&m) && m.is_dir() => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    prune_pending.insert(meta.session_id);
                    continue;
                }
                _ => {
                    keep_pending.insert(meta.session_id);
                    continue;
                }
            }
            let unread = pending_turns(&turns, after_turn_index).and_then(|mut files| {
                files.try_fold(None, |max: Option<usize>, item| {
                    let (i, _) = item?;
                    Ok(if horizon.is_none_or(|h| i <= h) {
                        Some(max.map_or(i, |m| m.max(i)))
                    } else {
                        max
                    })
                })
            });
            let through = match unread {
                Ok(None) => {
                    prune_pending.insert(meta.session_id);
                    continue;
                }
                Ok(max) => max,
                // Let batch report the error and apply per-session backoff.
                Err(_) => horizon,
            };
            keep_pending.insert(meta.session_id.clone());
            found.push((
                cursor.map_or(0, |c| c.last_digested_at_ms),
                activity,
                Candidate {
                    workspace,
                    session_id: meta.session_id,
                    session_dir,
                    after_turn_index,
                    through,
                    activity_ms: activity,
                    idle_ms: idle,
                    has_terminal_last_turn,
                    delegated,
                },
            ));
        }
    }
    // User main sessions strictly outrank delegation backlogs: the class sorts
    // ahead of recency and cursor age so a burst of delegated child sessions
    // can never pin the user's own conversations behind them. Within a class
    // the oldest-unread, longest-idle session still leads.
    found.sort_unstable_by(|(ta, aa, a), (tb, ab, b)| {
        (a.delegated, ta, aa, &a.session_id, a.workspace).cmp(&(
            b.delegated,
            tb,
            ab,
            &b.session_id,
            b.workspace,
        ))
    });
    prune_pending.retain(|id| !keep_pending.contains(id));
    Ok(ScanOutcome {
        candidates: found.into_iter().map(|(_, _, c)| c).collect(),
        prune_pending,
    })
}

// Project only visible dialogue; never stringify a round, a tool result, a
// thinking item, attachment, or message metadata as a fallback.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Turn {
    #[serde(alias = "turn_index")]
    turn_index: usize,
    #[serde(alias = "session_id")]
    session_id: Option<String>,
    status: String,
    #[serde(alias = "turn_kind", alias = "turnKind")]
    kind: Option<String>,
    #[serde(alias = "user_message")]
    user_message: Option<Message>,
    #[serde(default, alias = "model_rounds")]
    model_rounds: Vec<Round>,
}

#[derive(Deserialize)]
struct Message {
    #[serde(default, deserialize_with = "user_content")]
    content: String,
}

// Older stored inputs can contain message/content blocks instead of a flat
// string. Attachments and tool/thought blocks have no visible user text here.
fn user_content<'de, D: serde::Deserializer<'de>>(de: D) -> Result<String, D::Error> {
    use serde_json::Value;
    let value = match Value::deserialize(de)? {
        Value::String(text) => return Ok(text),
        Value::Null => return Ok(String::new()),
        value @ (Value::Object(_) | Value::Array(_)) => value,
        _ => return Err(serde::de::Error::custom("invalid user content")),
    };
    let is_user = |v: &Value| v.get("role").is_none_or(|r| r.as_str() == Some("user"));
    if !is_user(&value) {
        return Ok(String::new());
    }
    let content = match value.get("type").and_then(Value::as_str) {
        None | Some("message") => value.get("content").unwrap_or(&value),
        _ => &value,
    };
    let blocks = content
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(content));
    Ok(blocks
        .iter()
        .filter(|b| is_user(b))
        .filter_map(|b| {
            b.as_str()
                .or_else(|| match b.get("type").and_then(Value::as_str) {
                    None | Some("text" | "input_text") => b.get("text")?.as_str(),
                    _ => None,
                })
        })
        .collect::<Vec<_>>()
        .join("\n"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Round {
    #[serde(default, alias = "text_items")]
    text_items: Vec<TextItem>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TextItem {
    content: String,
    #[serde(alias = "is_subagent_item")]
    is_subagent_item: Option<bool>,
    #[serde(alias = "subagent_session_id")]
    subagent_session_id: Option<String>,
    #[serde(alias = "parent_task_tool_id")]
    parent_task_tool_id: Option<String>,
}

// Handle nested blocks and discard the tail of a truncated, unclosed block.
// The ACP wrapper's footer itself quotes the opening tag; remove that line
// along with the wrapper, not the user's actual message following it.
fn strip_block(text: &str, open: &str, close: &str) -> String {
    let mut visible = String::new();
    let mut rest = text;
    let mut depth = 0usize;
    while let Some((before, tag)) = rest.split_once('<') {
        if depth == 0 {
            visible.push_str(before);
        }
        if let Some(tail) = tag.strip_prefix(open) {
            depth += 1;
            rest = tail;
        } else if let Some(tail) = tag.strip_prefix(close) {
            if depth == 0 {
                visible.clear(); // An orphan closing tag: fail closed on its prefix.
            }
            depth = depth.saturating_sub(1);
            rest = tail;
            if depth == 0
                && open == "flint_session_context>"
                && tail
                    .trim_start()
                    .starts_with("Respond directly to the user's message below")
            {
                rest = tail
                    .trim_start()
                    .split_once('\n')
                    .map_or("", |(_, message)| message);
            }
        } else {
            if depth == 0 {
                visible.push('<');
            }
            rest = tag;
        }
    }
    if depth == 0 {
        visible.push_str(rest);
    }
    visible
}

fn excerpt(text: &str, limit: usize) -> String {
    let mut text = Cow::Borrowed(text);
    for (open, close) in [
        ("flint_session_context>", "/flint_session_context>"),
        ("think>", "/think>"),
        ("thinking>", "/thinking>"),
    ] {
        if text.contains(open) || text.contains(close) {
            text = Cow::Owned(strip_block(&text, open, close));
        }
    }
    text.trim().chars().take(limit).collect()
}

fn turn_text(turn: &Turn) -> String {
    if turn.kind.is_some() && !one_of(turn.kind.as_deref(), &["user_dialog", "userDialog"]) {
        return String::new(); // local commands and manual compaction are not dialogue
    }
    let user = turn
        .user_message
        .as_ref()
        .map_or("", |m| m.content.as_str());
    let user = excerpt(user, 700);
    let assistant = turn
        .model_rounds
        .iter()
        .flat_map(|r| &r.text_items)
        .filter(|t| {
            t.is_subagent_item != Some(true)
                && t.subagent_session_id.is_none()
                && t.parent_task_tool_id.is_none()
        })
        .map(|t| t.content.trim())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    let assistant = excerpt(&assistant, 900);
    if user.is_empty() && assistant.is_empty() {
        String::new()
    } else {
        format!(
            "[Turn {}]\nUser: {user}\nAssistant: {assistant}\n\n",
            turn.turn_index
        )
    }
}

pub(super) fn batch(candidate: &Candidate) -> MemoryResult<Option<(usize, String)>> {
    let dir = &candidate.session_dir;
    let turns_dir = dir.join("turns");
    if !plain_dir(&turns_dir) || !unchanged(candidate) {
        return Ok(None);
    }
    let mut paths: Vec<_> =
        pending_turns(&turns_dir, candidate.after_turn_index)?.collect::<MemoryResult<_>>()?;
    paths.sort_unstable_by_key(|(index, _)| *index);
    let mut last = None;
    let mut transcript = String::new();
    let mut chars = 0;
    let mut count = 0;
    let mut paths = paths.into_iter().peekable();
    while let Some((index, path)) = paths.next() {
        if candidate.through.is_some_and(|max| index > max) {
            break;
        }
        let turn = if paths.peek().is_some_and(|(next, _)| *next == index) {
            Err(MemoryError::InvalidEntry(format!(
                "Duplicate turn index at {path:?}"
            )))
        } else {
            read_json::<Turn>(&path).and_then(|t| {
                if t.turn_index != index
                    || t.session_id
                        .as_ref()
                        .is_some_and(|id| id != &candidate.session_id)
                {
                    Err(MemoryError::InvalidEntry(format!(
                        "Turn identity mismatch at {path:?}"
                    )))
                } else {
                    Ok(t)
                }
            })
        };
        let turn = match turn {
            Ok(turn) => turn,
            Err(_) if last.is_some() => break, // deliver the valid prefix, retry the barrier next time
            Err(e) => return Err(e),
        };
        if one_of(Some(&turn.status), TERMINAL_NON_COMPLETED_STATUSES) {
            // Terminal non-completed turn: no eligible dialogue to distill, but
            // advance the watermark past it so failed/cancelled sessions do not
            // remain wedged in pending forever.
            last = Some(index);
            continue;
        }
        if !turn.status.eq_ignore_ascii_case("completed") {
            // Only explicitly known non-terminal statuses (e.g. `inprogress`)
            // may be skipped as crashed zombie turns, and only when superseded
            // by a later turn file on disk OR when metadata explicitly records
            // a terminal `lastTurn.status` and the session has been idle >= 1h.
            // Unknown future statuses stay fail-safe (`break`).
            if one_of(Some(&turn.status), ZOMBIE_NON_TERMINAL_STATUSES)
                && (paths.peek().is_some()
                    || (candidate.has_terminal_last_turn
                        && candidate.idle_ms >= STALE_INPROGRESS_IDLE_MS))
            {
                last = Some(index);
                continue;
            }
            break; // a live or unknown turn may still acquire content
        }
        let text = turn_text(&turn);
        let size = text.chars().count();
        if chars + size > MAX_CHARS {
            break; // leave the entire turn for the next batch
        }
        transcript.push_str(&text);
        chars += size;
        last = Some(index); // a genuinely empty completed turn is consumed too
        count += 1;
        if count == MAX_TURNS {
            break;
        }
    }
    Ok(last.map(|index| (index, transcript)))
}

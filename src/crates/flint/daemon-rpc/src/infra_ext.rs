//! Extended infrastructure, filesystem, file-watch, search-stream, ACP lifecycle,
//! diagnostics, app-update, HTML preview, character-pack, and desktop-control
//! JSON-RPC command pack for `flint-daemon`.
//!
//! Zero Tauri dependencies — relies strictly on crates already in
//! `flint-daemon-rpc/Cargo.toml` (`std`, `serde`, `serde_json`, `tokio`, `chrono`,
//! `uuid`) plus sibling daemon stores (`ConfigStore`, `WorkspaceStore`, `system`).

#[path = "external_listener.rs"]
mod external_listener;

use crate::chat_ai::{BoundedLruMap, BoundedLruSet};
use crate::config::{atomic_write_json, resolve_flint_data_dir, unwrap_request, ConfigStore};
use crate::search_bridge::SearchIndexBridge;
use crate::system::check_command;
use crate::workspace::{ExplorerNodeDto, WorkspaceInfoDto, WorkspaceStore};
use crate::{DaemonEventBus, DaemonRouter};
use chrono::Utc;
use dashmap::DashMap;
use futures_util::StreamExt;
use notify::{
    event::{ModifyKind, RenameMode},
    Config as NotifyConfig, Event as NotifyEvent, EventKind as NotifyEventKind, RecommendedWatcher,
    RecursiveMode, Watcher,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command as TokioCommand};
use tokio::sync::{mpsc, oneshot, Mutex};
use uuid::Uuid;

// ─── Constants ───────────────────────────────────────────────────────────────

const FILE_SEARCH_PROGRESS_EVENT: &str = "file-search://progress";
const FILE_SEARCH_COMPLETE_EVENT: &str = "file-search://complete";
const FILE_SEARCH_ERROR_EVENT: &str = "file-search://error";
const FILE_WATCH_STATUS_CHANGED_EVENT: &str = "file-watch-status-changed";
const FILE_SYSTEM_CHANGED_EVENT: &str = "file-system-changed";
const APP_UPDATE_PROGRESS_EVENT: &str = "app-update://progress";
const WORKSPACE_CATALOG_CHANGED_EVENT: &str = "workspace-catalog-changed";

const MAX_BROWSER_DROP_FILES: usize = 4096;
const MAX_UPLOADED_IMAGES: usize = 64;
const MAX_DROPPED_FILES: usize = 128;
const MAX_ACTIVE_SEARCHES: usize = 128;
const MAX_ACP_SESSIONS: usize = 64;
const MAX_ACP_CANCELLED_TURNS: usize = 128;
const MAX_ACP_PERMISSION_DECISIONS: usize = 256;
const MAX_HTML_PREVIEWS: usize = 32;
const MAX_FRONTEND_UPDATES: usize = 64;
const MAX_CONTROL_RESULTS: usize = 128;
const MAX_STARTUP_EVENTS: usize = 256;
const MAX_SCAN_FILES: usize = 25_000;
const MAX_LINE_COUNT_FILE_BYTES: u64 = 512 * 1024;
const MAX_CONTENT_SEARCH_FILE_BYTES: u64 = 2 * 1024 * 1024;
const DEFAULT_FILENAME_SEARCH_LIMIT: usize = 512;
const DEFAULT_CONTENT_SEARCH_LIMIT: usize = 1_000;
const HARD_MAX_SEARCH_LIMIT: usize = 2_000;
const SEARCH_SKIPPED_DIRS: &[&str] = &[
    ".git",
    ".svn",
    ".hg",
    "node_modules",
    "target",
    ".turbo",
    ".vite",
    "dist",
    "build",
];
const BINARY_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "bmp", "ico", "webp", "avif", "tiff", "pdf", "zip", "tar", "gz",
    "tgz", "bz2", "xz", "7z", "rar", "exe", "dll", "so", "dylib", "bin", "wasm", "o", "obj", "a",
    "lib", "rlib", "class", "jar", "pyc", "pyo", "mp3", "mp4", "mov", "avi", "mkv", "wav", "flac",
    "ogg", "ttf", "otf", "woff", "woff2", "eot", "sqlite", "sqlite3", "db", "dmg", "pkg", "deb",
    "rpm",
];

const WORKSPACE_ICON_PRESET_COLORS: &[&str] = &[
    "default", "blue", "cyan", "green", "yellow", "orange", "red", "purple", "pink",
];

const WORKSPACE_ICON_GLYPHS: &[&str] = &[
    "default",
    "code",
    "learning",
    "design",
    "documents",
    "research",
    "web",
    "mobile",
    "games",
    "data",
    "business",
    "tools",
    "travel",
    "food",
    "fitness",
    "music",
    "reading",
    "home",
    "finance",
    "photography",
    "pets",
    "nature",
    "shopping",
    "movies",
];

const DEFAULT_CHARACTER_STATES: &[&str] = &["idle", "thinking", "working", "happy", "error"];

struct BuiltinAcpPreset {
    id: &'static str,
    display_name: &'static str,
    command: &'static str,
    args: &'static [&'static str],
    tool_command: &'static str,
    install_package: Option<&'static str>,
    adapter_package: Option<&'static str>,
    adapter_bin: Option<&'static str>,
}

const BUILTIN_ACP_PRESETS: &[BuiltinAcpPreset] = &[
    BuiltinAcpPreset {
        id: "claude-code",
        display_name: "Claude Code",
        command: "npx",
        args: &["--yes", "@agentclientprotocol/claude-agent-acp@latest"],
        tool_command: "claude",
        install_package: Some("@anthropic-ai/claude-code"),
        adapter_package: Some("@agentclientprotocol/claude-agent-acp"),
        adapter_bin: Some("claude-agent-acp"),
    },
    BuiltinAcpPreset {
        id: "codex",
        display_name: "Codex CLI",
        command: "npx",
        args: &["--yes", "@agentclientprotocol/codex-acp@latest"],
        tool_command: "codex",
        install_package: Some("@openai/codex"),
        adapter_package: Some("@agentclientprotocol/codex-acp"),
        adapter_bin: Some("codex-acp"),
    },
    BuiltinAcpPreset {
        id: "opencode",
        display_name: "OpenCode",
        command: "opencode",
        args: &["acp"],
        tool_command: "opencode",
        install_package: Some("opencode-ai"),
        adapter_package: None,
        adapter_bin: None,
    },
    BuiltinAcpPreset {
        id: "agy",
        display_name: "Antigravity",
        command: "agy",
        args: &["acp", "--process-per-session"],
        tool_command: "agy",
        install_package: None,
        adapter_package: None,
        adapter_bin: None,
    },
    BuiltinAcpPreset {
        id: "dsh",
        display_name: "DeepSeek Harness",
        command: "dsh",
        args: &["--profile", "openbitfun-acp"],
        tool_command: "dsh",
        install_package: Some("@deepseek-ai/dsh"),
        adapter_package: None,
        adapter_bin: None,
    },
    BuiltinAcpPreset {
        id: "omp",
        display_name: "Oh My Pi",
        command: "omp",
        args: &["acp"],
        tool_command: "omp",
        install_package: None,
        adapter_package: None,
        adapter_bin: None,
    },
    BuiltinAcpPreset {
        id: "cursor",
        display_name: "Cursor Agent",
        command: "agent",
        args: &["acp"],
        tool_command: "agent",
        install_package: None,
        adapter_package: None,
        adapter_bin: None,
    },
    BuiltinAcpPreset {
        id: "flint-freehand",
        display_name: "Flint Freehand",
        command: "flint-freehand",
        args: &["acp"],
        tool_command: "flint-freehand",
        install_package: None,
        adapter_package: None,
        adapter_bin: None,
    },
    BuiltinAcpPreset {
        id: "gemini",
        display_name: "Gemini CLI",
        command: "gemini",
        args: &[],
        tool_command: "gemini",
        install_package: None,
        adapter_package: None,
        adapter_bin: None,
    },
];

fn find_builtin_acp_preset(client_id: &str) -> Option<&'static BuiltinAcpPreset> {
    let canonical = match client_id {
        "antigravity" => "agy",
        "freehand" => "flint-freehand",
        other => other,
    };
    BUILTIN_ACP_PRESETS.iter().find(|p| p.id == canonical)
}

const FILE_WATCH_DEBOUNCE_MS: u64 = 150;
const ACP_RPC_TIMEOUT_SECS: u64 = 60;
const ACP_NPM_ADAPTER_TIMEOUT_SECS: u64 = 120;
const ACP_CLI_INSTALL_TIMEOUT_SECS: u64 = 600;
const ACP_PERMISSION_TIMEOUT_SECS: u64 = 600;
const ACP_STDERR_TAIL_LINES: usize = 32;

const FILE_WATCH_EXCLUDED_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    ".svn",
    ".hg",
    "target",
    ".turbo",
    ".vite",
    "dist",
    "build",
    "out",
    ".next",
    ".nuxt",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    "venv",
    ".venv",
    "coverage",
];

static DOWNLOAD_ID_SEQ: AtomicU32 = AtomicU32::new(1);
static UPLOAD_ID_SEQ: AtomicU64 = AtomicU64::new(1);
static PRODUCT_CONTROL_REV: AtomicU64 = AtomicU64::new(1);

// ─── Pure-Rust SHA-256 (FIPS 180-4) ──────────────────────────────────────────

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

fn sha256_hex(data: &[u8]) -> String {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity((data.len() + 9).div_ceil(64) * 64);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = String::with_capacity(64);
    for word in h {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{word:08x}");
    }
    out
}

/// Computes lowercase SHA-256 hex matching the web editor's external-sync check:
/// strips optional UTF-8 BOM and normalizes `\r\n` / `\r` line endings to `\n`.
fn editor_sync_sha256_hex(raw: &[u8]) -> String {
    let stripped = raw.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(raw);
    let mut normalized = Vec::with_capacity(stripped.len());
    let mut idx = 0usize;
    while idx < stripped.len() {
        if stripped[idx] == b'\r' {
            normalized.push(b'\n');
            if idx + 1 < stripped.len() && stripped[idx + 1] == b'\n' {
                idx += 2;
            } else {
                idx += 1;
            }
        } else {
            normalized.push(stripped[idx]);
            idx += 1;
        }
    }
    sha256_hex(&normalized)
}

// ─── Pure-Rust Base64 Encode / Decode (RFC 4648) ─────────────────────────────

const B64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut idx = 0usize;
    while idx < input.len() {
        let b0 = input[idx];
        let b1 = if idx + 1 < input.len() { input[idx + 1] } else { 0 };
        let b2 = if idx + 2 < input.len() { input[idx + 2] } else { 0 };
        let triple = ((u32::from(b0)) << 16) | ((u32::from(b1)) << 8) | u32::from(b2);

        out.push(B64_ALPHABET[((triple >> 18) & 0x3f) as usize] as char);
        out.push(B64_ALPHABET[((triple >> 12) & 0x3f) as usize] as char);
        if idx + 1 < input.len() {
            out.push(B64_ALPHABET[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if idx + 2 < input.len() {
            out.push(B64_ALPHABET[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        idx += 3;
    }
    out
}

fn base64_decode_char(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' | b'-' => Some(62),
        b'/' | b'_' => Some(63),
        _ => None,
    }
}

fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if cleaned.is_empty() {
        return Ok(Vec::new());
    }
    if cleaned.len() % 4 == 1 {
        return Err("Invalid base64 length".to_string());
    }

    let mut out = Vec::with_capacity((cleaned.len() / 4) * 3);
    let mut i = 0usize;
    while i < cleaned.len() {
        let remaining = cleaned.len() - i;
        let c0 = base64_decode_char(cleaned[i])
            .ok_or_else(|| "Invalid base64 character".to_string())?;
        let c1 = base64_decode_char(cleaned[i + 1])
            .ok_or_else(|| "Invalid base64 character".to_string())?;
        let c2 = if remaining > 2 && cleaned[i + 2] != b'=' {
            Some(
                base64_decode_char(cleaned[i + 2])
                    .ok_or_else(|| "Invalid base64 character".to_string())?,
            )
        } else {
            None
        };
        let c3 = if remaining > 3 && cleaned[i + 3] != b'=' {
            Some(
                base64_decode_char(cleaned[i + 3])
                    .ok_or_else(|| "Invalid base64 character".to_string())?,
            )
        } else {
            None
        };

        out.push((c0 << 2) | (c1 >> 4));
        if let Some(v2) = c2 {
            out.push((c1 << 4) | (v2 >> 2));
            if let Some(v3) = c3 {
                out.push((v2 << 6) | v3);
            }
        }
        i += 4;
    }
    Ok(out)
}

// ─── Shared Helpers ──────────────────────────────────────────────────────────

fn now_iso_utc() -> String {
    Utc::now().to_rfc3339()
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn param_str<'a>(req: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(val) = req.get(*key).and_then(Value::as_str) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    None
}

fn param_bool(req: &Value, keys: &[&str]) -> Option<bool> {
    for key in keys {
        if let Some(val) = req.get(*key).and_then(Value::as_bool) {
            return Some(val);
        }
    }
    None
}

fn param_u64(req: &Value, keys: &[&str]) -> Option<u64> {
    for key in keys {
        if let Some(val) = req.get(*key).and_then(Value::as_u64) {
            return Some(val);
        }
    }
    None
}

fn param_string_vec(req: &Value, keys: &[&str]) -> Option<Vec<String>> {
    for key in keys {
        if let Some(arr) = req.get(*key).and_then(Value::as_array) {
            return Some(
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect(),
            );
        }
    }
    None
}

fn sanitize_id(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(64));
    for ch in raw.chars().take(64) {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    if out.is_empty() {
        "item".to_string()
    } else {
        out
    }
}

fn strip_windows_verbatim(path: PathBuf) -> String {
    let raw = path.to_string_lossy().into_owned();
    #[cfg(target_os = "windows")]
    {
        if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{rest}");
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return rest.to_string();
        }
    }
    raw
}

fn normalize_path_key(path: &str) -> String {
    let trimmed = path.trim().trim_end_matches(['/', '\\']);
    #[cfg(target_os = "windows")]
    {
        trimmed.replace('/', "\\").to_ascii_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        if trimmed.is_empty() && path.trim().starts_with('/') {
            "/".to_string()
        } else {
            trimmed.to_string()
        }
    }
}

fn safe_relative_join(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let trimmed = relative.trim().trim_start_matches(['/', '\\']);
    if trimmed.is_empty() {
        return Err("Relative path must not be empty".to_string());
    }
    let rel_path = Path::new(trimmed);
    let mut clean = PathBuf::new();
    for comp in rel_path.components() {
        match comp {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("Path traversal is not allowed: '{relative}'"));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err("Relative path resolved to empty".to_string());
    }
    Ok(root.join(clean))
}

fn generate_unique_sibling(path: &Path) -> PathBuf {
    if !path.exists() {
        return path.to_path_buf();
    }
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("item");
    let ext = path.extension().and_then(|s| s.to_str());
    for n in 1..10_000usize {
        let name = match ext {
            Some(e) => format!("{stem} ({n}).{e}"),
            None => format!("{stem} ({n})"),
        };
        let candidate = parent.join(name);
        if !candidate.exists() {
            return candidate;
        }
    }
    parent.join(format!("{stem}-{}", Uuid::new_v4().simple()))
}

fn mime_type_for_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" | "cjs" => "application/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "txt" | "md" => "text/plain; charset=utf-8",
        "xml" => "application/xml; charset=utf-8",
        "wasm" => "application/wasm",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

fn language_for_extension(ext: &str) -> Option<&'static str> {
    match ext {
        "rs" => Some("Rust"),
        "ts" | "tsx" | "mts" | "cts" => Some("TypeScript"),
        "js" | "jsx" | "mjs" | "cjs" => Some("JavaScript"),
        "py" | "pyi" => Some("Python"),
        "go" => Some("Go"),
        "java" => Some("Java"),
        "kt" | "kts" => Some("Kotlin"),
        "c" | "h" => Some("C"),
        "cc" | "cpp" | "cxx" | "hpp" | "hh" => Some("C++"),
        "cs" => Some("C#"),
        "rb" => Some("Ruby"),
        "php" => Some("PHP"),
        "swift" => Some("Swift"),
        "sh" | "bash" | "zsh" => Some("Shell"),
        "ps1" => Some("PowerShell"),
        "html" | "htm" => Some("HTML"),
        "css" | "scss" | "sass" | "less" => Some("CSS"),
        "json" => Some("JSON"),
        "yaml" | "yml" => Some("YAML"),
        "toml" => Some("TOML"),
        "md" | "mdx" => Some("Markdown"),
        "sql" => Some("SQL"),
        "tex" => Some("LaTeX"),
        _ => None,
    }
}

fn is_valid_hex_color(color: &str) -> bool {
    let bytes = color.as_bytes();
    bytes.len() == 7
        && bytes[0] == b'#'
        && bytes[1..].iter().all(|b| b.is_ascii_hexdigit())
}

fn is_valid_icon_color(color: &str) -> bool {
    WORKSPACE_ICON_PRESET_COLORS.contains(&color) || is_valid_hex_color(color)
}

use crate::config::redact_sensitive_config;

// ─── Domain State Structs ────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceIconRecord {
    version: u32,
    revision: u64,
    mode: String,
    color: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    glyph: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    asset_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dark_asset_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceIconSnapshot {
    workspace_id: String,
    icon: WorkspaceIconRecord,
    #[serde(skip_serializing_if = "Option::is_none")]
    image_data: Option<String>,
    image_unavailable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    dark_image_data: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dark_image_unavailable: Option<bool>,
    supports_themed_images: bool,
    supported_glyphs: Vec<String>,
}

impl WorkspaceIconSnapshot {
    fn default_for(workspace_id: &str) -> Self {
        Self {
            workspace_id: workspace_id.to_string(),
            icon: WorkspaceIconRecord {
                version: 1,
                revision: 0,
                mode: "default".to_string(),
                color: "default".to_string(),
                glyph: Some("default".to_string()),
                asset_id: None,
                dark_asset_id: None,
            },
            image_data: None,
            image_unavailable: false,
            dark_image_data: None,
            dark_image_unavailable: Some(false),
            supports_themed_images: true,
            supported_glyphs: WORKSPACE_ICON_GLYPHS
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceExtPersistedState {
    #[serde(default)]
    primary_assistant_workspace_id: Option<String>,
    #[serde(default)]
    opened_order: Vec<String>,
    #[serde(default)]
    removed_recent_ids: Vec<String>,
    #[serde(default)]
    remote_workspaces: HashMap<String, Value>,
}

struct LocalDownloadSink {
    staging_path: PathBuf,
    destination: PathBuf,
    file: Option<File>,
    offset: u64,
}

struct WorkspaceUploadSink {
    destination: PathBuf,
    staging_path: PathBuf,
    file: Option<File>,
    bytes_written: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileWatchEntry {
    path: String,
    recursive: bool,
    #[serde(skip)]
    backend_root: PathBuf,
}

struct FileWatchState {
    watches: HashMap<String, FileWatchEntry>,
    healthy: bool,
    failure: Option<Value>,
    watcher: Option<RecommendedWatcher>,
    debounce_task: Option<tokio::task::JoinHandle<()>>,
    event_tx: Option<mpsc::UnboundedSender<notify::Result<NotifyEvent>>>,
    generation: u64,
}

impl Default for FileWatchState {
    fn default() -> Self {
        Self::new()
    }
}

impl FileWatchState {
    fn new() -> Self {
        Self {
            watches: HashMap::new(),
            healthy: true,
            failure: None,
            watcher: None,
            debounce_task: None,
            event_tx: None,
            generation: 0,
        }
    }

    fn status_value(&self) -> Value {
        let mut watched_paths: Vec<String> = self
            .watches
            .values()
            .map(|entry| entry.path.clone())
            .collect();
        watched_paths.sort();
        serde_json::json!({
            "healthy": self.healthy,
            "watchedPaths": watched_paths,
            "failure": self.failure,
        })
    }

    fn shutdown_watcher(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.watcher = None;
        self.event_tx = None;
        if let Some(handle) = self.debounce_task.take() {
            handle.abort();
        }
    }
}

#[derive(Debug, Clone)]
struct AcpSessionState {
    client_id: String,
    remote_session_id: Option<String>,
    current_model_id: Option<String>,
    config_values: HashMap<String, Value>,
    active_turn_id: Option<String>,
    cancelled_turns: BoundedLruSet<String>,
}

impl Default for AcpSessionState {
    fn default() -> Self {
        Self {
            client_id: String::new(),
            remote_session_id: None,
            current_model_id: None,
            config_values: HashMap::new(),
            active_turn_id: None,
            cancelled_turns: BoundedLruSet::new(MAX_ACP_CANCELLED_TURNS),
        }
    }
}

#[derive(Debug)]
struct AcpRuntimeState {
    client_statuses: HashMap<String, String>,
    sessions: BoundedLruMap<String, AcpSessionState>,
    permission_decisions: BoundedLruMap<String, Value>,
    downloaded_adapters: HashSet<String>,
}

impl Default for AcpRuntimeState {
    fn default() -> Self {
        Self {
            client_statuses: HashMap::new(),
            sessions: BoundedLruMap::new(MAX_ACP_SESSIONS),
            permission_decisions: BoundedLruMap::new(MAX_ACP_PERMISSION_DECISIONS),
            downloaded_adapters: HashSet::new(),
        }
    }
}

#[derive(Debug, Clone)]
struct AcpRpcError {
    code: i64,
    message: String,
    data: Option<Value>,
}

impl AcpRpcError {
    fn is_method_not_found(&self) -> bool {
        self.code == -32601
    }

    fn display_message(&self) -> String {
        if let Some(data) = &self.data {
            format!("ACP error ({}): {} ({data})", self.code, self.message)
        } else {
            format!("ACP error ({}): {}", self.code, self.message)
        }
    }
}

#[derive(Debug, Clone)]
struct AcpPermissionDecision {
    approve: bool,
    option_id: Option<String>,
}

struct PendingAcpPermission {
    client_id: String,
    sender: oneshot::Sender<AcpPermissionDecision>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AcpRoundItemKind {
    Text,
    Tool,
}

#[derive(Debug, Clone)]
struct AcpToolSnapshot {
    title: String,
    tool_name: String,
    raw_input: Option<Value>,
}

#[derive(Debug, Default, Clone)]
struct AcpTurnStreamState {
    turn_id: Option<String>,
    round_index: usize,
    current_round_id: Option<String>,
    last_item_kind: Option<AcpRoundItemKind>,
    current_round_has_tool_calls: bool,
    last_round_text: String,
    tool_calls: HashMap<String, AcpToolSnapshot>,
}

#[derive(Debug, Default, Clone)]
struct AcpSessionLiveMeta {
    client_id: String,
    remote_session_id: String,
    current_model_id: Option<String>,
    available_models: Vec<Value>,
    model_config_id: Option<String>,
    config_options: Vec<Value>,
    config_values: HashMap<String, Value>,
    available_commands: Option<Vec<Value>>,
    context_usage: Option<Value>,
    agent_disconnected: bool,
    cancelled_turns: HashSet<String>,
    stream: AcpTurnStreamState,
}

struct AcpLiveClient {
    client_id: String,
    write_tx: mpsc::UnboundedSender<String>,
    next_req_id: AtomicU64,
    pending_requests: Arc<DashMap<String, oneshot::Sender<Result<Value, AcpRpcError>>>>,
    child: Mutex<Option<Child>>,
    reader_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    writer_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    stderr_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    stderr_tail: Arc<std::sync::Mutex<Vec<String>>>,
    alive: AtomicBool,
}

struct AcpLiveCoordinator {
    live_clients: DashMap<String, Arc<AcpLiveClient>>,
    connect_locks: DashMap<String, Arc<Mutex<()>>>,
    session_meta: DashMap<String, AcpSessionLiveMeta>,
    remote_to_flow: DashMap<(String, String), String>,
    pending_permissions: DashMap<String, PendingAcpPermission>,
}

impl AcpLiveCoordinator {
    fn new() -> Self {
        Self {
            live_clients: DashMap::new(),
            connect_locks: DashMap::new(),
            session_meta: DashMap::new(),
            remote_to_flow: DashMap::new(),
            pending_permissions: DashMap::new(),
        }
    }

    fn connect_lock_for(&self, client_id: &str) -> Arc<Mutex<()>> {
        self.connect_locks
            .entry(client_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }
}

const DEFAULT_APP_UPDATE_REPO: &str = "YunMengXue42/flint";
const DEFAULT_GITHUB_API_BASE: &str = "https://api.github.com";
const DEFAULT_APP_UPDATE_MIRROR_BASE: &str = "https://leiyuyun.com/dl";
const DEFAULT_APP_UPDATE_RELEASES_MIRROR_URL: &str = "https://leiyuyun.com/api/releases";

#[derive(Debug, Clone, Default)]
struct InstalledReleaseMetadata {
    release_tag: Option<String>,
    git_head: Option<String>,
    frontend_revision: Option<String>,
    install_mode: Option<String>,
}

fn resolve_electron_install_dir(daemon_exe_dir: &Path) -> PathBuf {
    let is_bin_dir = daemon_exe_dir
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case("bin"));
    if is_bin_dir {
        if let Some(parent) = daemon_exe_dir.parent() {
            let is_resources_dir = parent
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case("resources"));
            if is_resources_dir {
                if let Some(app_root) = parent.parent() {
                    return app_root.to_path_buf();
                }
            }
        }
    }
    daemon_exe_dir.to_path_buf()
}

fn read_json_file_best_effort(path: &Path) -> Option<Value> {
    let raw = fs::read_to_string(path).ok()?;
    // Launcher metadata may have been written by Windows PowerShell.
    serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()
}

fn non_empty_json_str(value: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(s) = value
            .get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_string());
        }
    }
    None
}

fn detect_installed_release_metadata(
    install_dir: &Path,
    app_version: &str,
) -> InstalledReleaseMetadata {
    let mut meta = InstalledReleaseMetadata::default();

    // 1. Check active-runtime.json (used by Electron unpacked-direct / launcher layouts)
    let runtime_candidates = [
        install_dir.join("active-runtime.json"),
        install_dir
            .parent()
            .map(|p| p.join("active-runtime.json"))
            .unwrap_or_default(),
    ];
    for candidate in runtime_candidates {
        if candidate.as_os_str().is_empty() || !candidate.is_file() {
            continue;
        }
        if let Some(json) = read_json_file_best_effort(&candidate) {
            if meta.release_tag.is_none() {
                meta.release_tag = non_empty_json_str(&json, &["releaseTag", "release_tag"]);
            }
            if meta.install_mode.is_none() {
                meta.install_mode = non_empty_json_str(&json, &["installMode", "install_mode"]);
            }
            break;
        }
    }

    // 2. Check flint-product-guard.json if present
    let guard_path = install_dir.join("flint-product-guard.json");
    if guard_path.is_file() {
        if let Some(json) = read_json_file_best_effort(&guard_path) {
            if meta.release_tag.is_none() {
                meta.release_tag = non_empty_json_str(&json, &["releaseTag", "release_tag"]);
            }
            if meta.git_head.is_none() {
                meta.git_head =
                    non_empty_json_str(&json, &["sourceRevision", "source_revision", "gitHead"]);
            }
            if meta.frontend_revision.is_none() {
                meta.frontend_revision =
                    non_empty_json_str(&json, &["frontendRevision", "frontend_revision"]);
            }
        }
    }

    // 3. Check Electron/web-ui version.json for gitCommit (include macOS capitalized Resources/)
    let version_candidates = [
        install_dir.join("resources").join("web-ui").join("dist").join("version.json"),
        install_dir.join("Resources").join("web-ui").join("dist").join("version.json"),
        install_dir.join("frontend").join("dist").join("version.json"),
        install_dir.join("version.json"),
    ];
    for candidate in version_candidates {
        if !candidate.is_file() {
            continue;
        }
        if let Some(json) = read_json_file_best_effort(&candidate) {
            if meta.release_tag.is_none() {
                meta.release_tag = non_empty_json_str(&json, &["releaseTag", "release_tag"]);
            }
            if meta.git_head.is_none() {
                meta.git_head = non_empty_json_str(&json, &["gitCommit", "git_commit", "gitHead"]);
            }
            break;
        }
    }

    // A bare Cargo version is common to many preview builds; it is not evidence of
    // an installed stable release tag. Keep the exact tag unknown in that case.
    if meta.release_tag.is_none()
        && ParsedUpdateReleaseTag::parse(app_version).is_some_and(|v| !v.prerelease.is_empty())
    {
        meta.release_tag = Some(format!("v{}", app_version.trim_start_matches(['v', 'V'])));
    }
    meta
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubReleaseAssetDto {
    name: String,
    browser_download_url: String,
    size: u64,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubReleaseDto {
    tag_name: String,
    name: Option<String>,
    body: Option<String>,
    html_url: String,
    published_at: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<GitHubReleaseAssetDto>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MirrorReleaseAssetDto {
    name: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    github_url: Option<String>,
    #[serde(default)]
    edge_url: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MirrorReleaseItemDto {
    tag: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    highlights: Vec<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<MirrorReleaseAssetDto>,
}

#[derive(Debug, Clone, Deserialize)]
struct MirrorReleasesEnvelopeDto {
    #[serde(default)]
    releases: Vec<MirrorReleaseItemDto>,
}

fn extract_url_origin(raw_url: &str) -> Option<&str> {
    let scheme_end = raw_url.find("://")?;
    let host_start = scheme_end + 3;
    match raw_url[host_start..].find('/') {
        Some(rel_slash) => Some(&raw_url[..host_start + rel_slash]),
        None => Some(raw_url),
    }
}

fn resolve_mirror_asset_url(
    asset: &MirrorReleaseAssetDto,
    repo: &str,
    tag: &str,
    mirror_url: &str,
) -> Option<String> {
    if let Some(gh) = asset
        .github_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(gh.to_string());
    }
    if let Some(edge) = asset
        .edge_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if edge.starts_with("http://") || edge.starts_with("https://") {
            return Some(edge.to_string());
        }
        if edge.starts_with('/') {
            if let Some(origin) = extract_url_origin(mirror_url) {
                return Some(format!("{origin}{edge}"));
            }
        }
    }
    let trimmed_repo = repo.trim();
    let trimmed_tag = tag.trim();
    let trimmed_name = asset.name.trim();
    if !trimmed_repo.is_empty() && !trimmed_tag.is_empty() && !trimmed_name.is_empty() {
        return Some(format!(
            "https://github.com/{trimmed_repo}/releases/download/{trimmed_tag}/{trimmed_name}"
        ));
    }
    None
}

impl MirrorReleaseItemDto {
    fn into_github_release(self, repo: &str, mirror_url: &str) -> GitHubReleaseDto {
        let tag = self.tag.trim().to_string();
        let body = self
            .body
            .filter(|b| !b.trim().is_empty())
            .or_else(|| {
                (!self.highlights.is_empty()).then(|| {
                    self.highlights
                        .iter()
                        .map(|line| format!("- {}", line.trim()))
                        .collect::<Vec<_>>()
                        .join("\n")
                })
            });
        let html_url = self
            .html_url
            .filter(|u| !u.trim().is_empty())
            .unwrap_or_else(|| format!("https://github.com/{}/releases/tag/{}", repo.trim(), tag));
        let assets = self
            .assets
            .into_iter()
            .filter_map(|asset| {
                let browser_download_url =
                    resolve_mirror_asset_url(&asset, repo, &tag, mirror_url)?;
                Some(GitHubReleaseAssetDto {
                    name: asset.name,
                    browser_download_url,
                    size: asset.size,
                })
            })
            .collect();
        GitHubReleaseDto {
            tag_name: tag,
            name: self.name,
            body,
            html_url,
            published_at: self.published_at,
            draft: false,
            prerelease: self.prerelease,
            assets,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteReleaseInfoDto {
    tag_name: String,
    name: String,
    body: String,
    html_url: String,
    published_at: Option<String>,
    prerelease: bool,
    asset_name: String,
    asset_url: String,
    asset_size: u64,
    checksums_url: Option<String>,
    /// Other compatible Windows executables available from the release page.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    alternative_asset_names: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum UpdatePrereleaseToken {
    Numeric(u64),
    AlphaNumeric(String),
}

impl Ord for UpdatePrereleaseToken {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        match (self, other) {
            (Self::Numeric(a), Self::Numeric(b)) => a.cmp(b),
            (Self::Numeric(_), Self::AlphaNumeric(_)) => std::cmp::Ordering::Less,
            (Self::AlphaNumeric(_), Self::Numeric(_)) => std::cmp::Ordering::Greater,
            (Self::AlphaNumeric(a), Self::AlphaNumeric(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for UpdatePrereleaseToken {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedUpdateReleaseTag {
    major: u64,
    minor: u64,
    patch: u64,
    prerelease: Vec<UpdatePrereleaseToken>,
}

impl ParsedUpdateReleaseTag {
    fn parse(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        let without_prefix = trimmed
            .strip_prefix('v')
            .or_else(|| trimmed.strip_prefix('V'))
            .unwrap_or(trimmed);
        let without_build = without_prefix.split('+').next()?.trim();
        let (core, pre_opt) = match without_build.split_once('-') {
            Some((core, pre)) => (core, Some(pre)),
            None => (without_build, None),
        };
        let mut core_parts = core.split('.');
        let major = core_parts.next()?.parse::<u64>().ok()?;
        let minor = core_parts.next()?.parse::<u64>().ok()?;
        let patch = core_parts.next()?.parse::<u64>().ok()?;
        if core_parts.next().is_some() {
            return None;
        }
        let prerelease = match pre_opt {
            Some(pre) if !pre.is_empty() => pre
                .split(['.', '-'])
                .filter(|part| !part.is_empty())
                .map(|part| match part.parse::<u64>() {
                    Ok(num) => UpdatePrereleaseToken::Numeric(num),
                    Err(_) => UpdatePrereleaseToken::AlphaNumeric(part.to_ascii_lowercase()),
                })
                .collect(),
            _ => Vec::new(),
        };
        Some(Self {
            major,
            minor,
            patch,
            prerelease,
        })
    }
}

impl Ord for ParsedUpdateReleaseTag {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(|| match (self.prerelease.is_empty(), other.prerelease.is_empty()) {
                (true, true) => std::cmp::Ordering::Equal,
                (true, false) => std::cmp::Ordering::Greater,
                (false, true) => std::cmp::Ordering::Less,
                (false, false) => self.prerelease.cmp(&other.prerelease),
            })
    }
}

impl PartialOrd for ParsedUpdateReleaseTag {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

fn is_remote_release_newer(installed_release_tag: Option<&str>, remote_tag: &str) -> bool {
    let remote_tag = remote_tag.trim();
    if remote_tag.is_empty() {
        return false;
    }
    match installed_release_tag.map(str::trim).filter(|s| !s.is_empty()) {
        Some(installed) => {
            if installed == remote_tag {
                return false;
            }
            match (
                ParsedUpdateReleaseTag::parse(installed),
                ParsedUpdateReleaseTag::parse(remote_tag),
            ) {
                (Some(installed_ver), Some(remote_ver)) => remote_ver > installed_ver,
                _ => true,
            }
        }
        None => true,
    }
}

fn score_electron_release_asset(
    asset_name: &str,
    target_os: &str,
    target_arch: &str,
    prefer_portable: bool,
) -> Option<u8> {
    let lower = asset_name.to_ascii_lowercase();
    let arch = match target_arch {
        "x86_64" | "x64" | "amd64" => "x64",
        "aarch64" | "arm64" => "arm64",
        "x86" | "i686" | "ia32" => "ia32",
        _ => return None,
    };
    let (stem, score) = match target_os {
        "windows" if !prefer_portable && lower.ends_with("-setup.exe") =>
            (lower.strip_suffix("-setup.exe")?, 100),
        "windows" if lower.ends_with("-portable.exe") =>
            (lower.strip_suffix("-portable.exe")?, 90),
        "windows" => (lower.strip_suffix(".zip")?, 75),
        "macos" if lower.ends_with(".zip") => (lower.strip_suffix(".zip")?, 100),
        "macos" => (lower.strip_suffix(".dmg")?, 90),
        "linux" => (lower.strip_suffix(".appimage")?, 100),
        _ => return None,
    };
    // Published Windows previews retain their track prefix. electron-builder
    // uses Flint-<version>-<arch> for the unrenamed assets.
    let preview_prefix = match target_os { "windows" => "flint-electron-win-", "macos" => "flint-electron-mac-",
        "linux" => "flint-electron-linux-", _ => return None };
    let (asset_arch, version) = if let Some(rest) = stem.strip_prefix(preview_prefix) {
        rest.split_once('-')?
    } else {
        let (raw_version, arch) = stem.strip_prefix("flint-")?.rsplit_once('-')?;
        // electron-builder macOS artifactName produces `Flint-<version>-mac-<arch>.dmg`.
        let version = if target_os == "macos" {
            raw_version.strip_suffix("-mac").unwrap_or(raw_version)
        } else {
            raw_version
        };
        (arch, version)
    };
    let dated_preview = stem.starts_with(preview_prefix) && version.split_once('-').is_some_and(|(date, n)|
        date.len() == 8 && date.bytes().all(|v| v.is_ascii_digit()) && !n.is_empty() && n.bytes().all(|v| v.is_ascii_digit()));
    (asset_arch == arch && (ParsedUpdateReleaseTag::parse(version).is_some() || dated_preview)).then_some(score)
}

fn select_electron_platform_release(
    releases: Vec<GitHubReleaseDto>,
    target_os: &str,
    target_arch: &str,
    requested_tag: Option<&str>,
    prefer_portable: bool,
) -> Option<RemoteReleaseInfoDto> {
    let wanted = requested_tag.map(str::trim).filter(|s| !s.is_empty());
    for rel in releases {
        if rel.draft || wanted.is_some_and(|tag| tag != rel.tag_name.trim()) {
            continue;
        }
        let best_asset = rel
            .assets
            .iter()
            .filter_map(|asset| {
                score_electron_release_asset(&asset.name, target_os, target_arch, prefer_portable)
                    .map(|score| (score, asset))
            })
            .max_by_key(|(score, _)| *score)
            .map(|(_, asset)| asset);
        let Some(asset) = best_asset else {
            continue;
        };
        let checksums_url = if target_os == "macos" {
            rel.assets
                .iter()
                .find(|a| a.name.eq_ignore_ascii_case("Flint-macOS-SHA256SUMS.txt"))
                .or_else(|| {
                    rel.assets
                        .iter()
                        .find(|a| a.name.eq_ignore_ascii_case("SHA256SUMS.txt"))
                })
                .map(|a| a.browser_download_url.clone())
        } else {
            rel.assets
                .iter()
                .find(|a| a.name.eq_ignore_ascii_case("SHA256SUMS.txt"))
                .map(|a| a.browser_download_url.clone())
        };

        return Some(RemoteReleaseInfoDto {
            tag_name: rel.tag_name.clone(),
            name: rel
                .name
                .filter(|n| !n.trim().is_empty())
                .unwrap_or_else(|| rel.tag_name.clone()),
            body: rel.body.unwrap_or_default(),
            html_url: rel.html_url,
            published_at: rel.published_at,
            prerelease: rel.prerelease,
            asset_name: asset.name.clone(),
            asset_url: asset.browser_download_url.clone(),
            asset_size: asset.size,
            checksums_url,
            alternative_asset_names: rel
                .assets
                .iter()
                .filter(|other| {
                    target_os == "windows"
                        && other.name != asset.name
                        && other.name.to_ascii_lowercase().ends_with(".exe")
                        && score_electron_release_asset(&other.name, target_os, target_arch, false)
                            .is_some()
                })
                .map(|other| other.name.clone())
                .collect(),
        });
    }
    None
}

fn ensure_updater_tls_provider() {
    openbitfun_core::service::remote_connect::ensure_rustls_crypto_provider();
    flint_host_paths::ensure_ring_crypto_provider();
}

fn build_updater_http_client(app_version: &str, timeout: Option<Duration>) -> Result<reqwest::Client, String> {
    ensure_updater_tls_provider();
    let mut builder = reqwest::Client::builder()
        .user_agent(format!("Flint-Updater/{app_version}"))
        .connect_timeout(Duration::from_secs(15));
    if let Some(t) = timeout {
        builder = builder.timeout(t);
    }
    builder
        .build()
        .map_err(|e| format!("Failed to create HTTP client for update operation: {e}"))
}

fn resolve_update_releases_mirror_url(api_base: &str, repo: &str) -> Option<String> {
    if let Ok(raw) = std::env::var("FLINT_UPDATE_RELEASES_MIRROR_URL") {
        let trimmed = raw.trim();
        return (!trimmed.is_empty()).then(|| trimmed.to_string());
    }
    if repo.trim().eq_ignore_ascii_case(DEFAULT_APP_UPDATE_REPO)
        && api_base
            .trim()
            .trim_end_matches('/')
            .eq_ignore_ascii_case(DEFAULT_GITHUB_API_BASE)
    {
        Some(DEFAULT_APP_UPDATE_RELEASES_MIRROR_URL.to_string())
    } else {
        None
    }
}

fn is_github_rate_limited(
    status: reqwest::StatusCode,
    headers: &reqwest::header::HeaderMap,
    body: &str,
) -> bool {
    if status != reqwest::StatusCode::FORBIDDEN && status != reqwest::StatusCode::TOO_MANY_REQUESTS
    {
        return false;
    }
    let remaining_zero = headers
        .get("x-ratelimit-remaining")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        == Some("0");
    if remaining_zero {
        return true;
    }
    let lower = body.to_ascii_lowercase();
    lower.contains("rate limit") || lower.contains("abuse detection")
}

fn format_github_releases_http_error(
    status: reqwest::StatusCode,
    headers: &reqwest::header::HeaderMap,
    body: &str,
    repo: &str,
) -> String {
    if is_github_rate_limited(status, headers, body) {
        format!(
            "GitHub Releases API rate limit exceeded (HTTP {}) for {repo}. Normal app use is unaffected; try again later or download from https://leiyuyun.com",
            status.as_u16()
        )
    } else {
        format!("GitHub Releases API returned HTTP {status} for {repo}")
    }
}

async fn fetch_releases_from_mirror(
    client: &reqwest::Client,
    mirror_url: &str,
    repo: &str,
) -> Result<Vec<GitHubReleaseDto>, String> {
    let resp = client
        .get(mirror_url)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|e| format!("Failed to query update mirror ({mirror_url}): {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "Update mirror returned HTTP {} for {}",
            resp.status(),
            mirror_url
        ));
    }
    let envelope: MirrorReleasesEnvelopeDto = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse update mirror payload: {e}"))?;
    let releases: Vec<GitHubReleaseDto> = envelope
        .releases
        .into_iter()
        .filter(|item| !item.tag.trim().is_empty())
        .map(|item| item.into_github_release(repo, mirror_url))
        .collect();
    if releases.is_empty() {
        return Err(format!("Update mirror returned no releases ({mirror_url})"));
    }
    Ok(releases)
}

async fn fetch_github_release_for_tag(
    api_base: &str,
    repo: &str,
    app_version: &str,
    requested_tag: Option<&str>,
    prefer_portable: bool,
) -> Result<Option<RemoteReleaseInfoDto>, String> {
    let mirror_url = resolve_update_releases_mirror_url(api_base, repo);
    fetch_github_release_for_tag_with_mirror(
        api_base,
        repo,
        app_version,
        requested_tag,
        prefer_portable,
        mirror_url.as_deref(),
    )
    .await
}

async fn fetch_github_release_for_tag_with_mirror(
    api_base: &str,
    repo: &str,
    app_version: &str,
    requested_tag: Option<&str>,
    prefer_portable: bool,
    mirror_url: Option<&str>,
) -> Result<Option<RemoteReleaseInfoDto>, String> {
    let client = build_updater_http_client(app_version, Some(Duration::from_secs(15)))?;

    if let Some(mirror) = mirror_url.map(str::trim).filter(|s| !s.is_empty()) {
        match fetch_releases_from_mirror(&client, mirror, repo).await {
            Ok(releases) => {
                if let Some(selected) = select_electron_platform_release(
                    releases,
                    std::env::consts::OS,
                    std::env::consts::ARCH,
                    requested_tag,
                    prefer_portable,
                ) {
                    return Ok(Some(selected));
                }
                log::debug!(
                    "Update mirror ({mirror}) had no matching release for {}/{}; falling back to GitHub API",
                    std::env::consts::OS,
                    std::env::consts::ARCH
                );
            }
            Err(err) => {
                log::warn!(
                    "Update mirror metadata fetch failed ({err}); falling back to GitHub Releases API"
                );
            }
        }
    }

    let url = format!(
        "{}/repos/{}/releases?per_page=15",
        api_base.trim_end_matches('/'),
        repo.trim()
    );
    let mut req = client
        .get(&url)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json");
    if let Ok(token) = std::env::var("GITHUB_TOKEN").or_else(|_| std::env::var("GH_TOKEN")) {
        let trimmed = token.trim();
        if !trimmed.is_empty() {
            req = req.bearer_auth(trimmed);
        }
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("Failed to query GitHub Releases ({repo}): {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let headers = resp.headers().clone();
        let body = resp.text().await.unwrap_or_default();
        return Err(format_github_releases_http_error(
            status, &headers, &body, repo,
        ));
    }
    let releases: Vec<GitHubReleaseDto> = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse GitHub Releases payload: {e}"))?;
    Ok(select_electron_platform_release(
        releases,
        std::env::consts::OS,
        std::env::consts::ARCH,
        requested_tag,
        prefer_portable,
    ))
}

fn is_update_dir_writable(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(
        ".flint-update-write-probe-{}-{}",
        std::process::id(),
        Uuid::new_v4().simple()
    ));
    match File::create(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn parse_sha256_for_asset(checksums_text: &str, asset_name: &str) -> Option<String> {
    let mut found: Option<String> = None;
    for raw in checksums_text.trim_start_matches('\u{feff}').lines() {
        let line = raw.trim();
        let Some((hash, file)) = line.split_once(char::is_whitespace) else { continue };
        let file = file.trim_start();
        if !file.strip_prefix('*').unwrap_or(file).eq_ignore_ascii_case(asset_name) { continue; }
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) { return None; }
        if found.as_ref().is_some_and(|prior| !prior.eq_ignore_ascii_case(hash)) { return None; }
        found = Some(hash.to_ascii_lowercase());
    }
    found
}

fn sanitize_update_asset_filename(asset_name: &str) -> Result<String, String> {
    let trimmed = asset_name.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains(['/', '\\', ':', '\0'])
        || trimmed.chars().any(char::is_control)
    {
        return Err(format!("Unsafe update asset filename: '{asset_name}'"));
    }
    Ok(trimmed.to_string())
}

fn classify_update_artifact(asset_name: &str) -> (&'static str, &'static str) {
    let lower = asset_name.trim().to_ascii_lowercase();
    if lower.ends_with("-portable.exe") {
        ("portable-exe", "reveal-package")
    } else if lower.ends_with(".msi")
        || (lower.ends_with(".exe") && (lower.contains("setup") || lower.contains("installer")))
    {
        ("nsis-installer", "launch-installer")
    } else if lower.ends_with(".exe") {
        ("portable-exe", "reveal-package")
    } else if lower.ends_with(".dmg") {
        ("dmg", "open-package")
    } else if lower.ends_with(".appimage") {
        ("appimage", "reveal-package")
    } else if lower.ends_with(".zip") || lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
        ("archive", "open-package")
    } else {
        ("unknown", "reveal-package")
    }
}

fn file_sha256_and_size(path: &Path) -> Result<(String, u64), String> {
    let mut file = File::open(path)
        .map_err(|e| format!("Failed to open {} for SHA-256 verification: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("Failed reading {}: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total += n as u64;
    }
    Ok((format!("{:x}", hasher.finalize()), total))
}

fn validate_downloaded_artifact_file(path: &Path, asset_name: &str) -> Result<(), String> {
    let meta = fs::metadata(path)
        .map_err(|e| format!("Failed to inspect downloaded artifact: {e}"))?;
    if meta.len() == 0 {
        return Err("Downloaded update artifact is empty".to_string());
    }
    let lower = asset_name.to_ascii_lowercase();
    if lower.ends_with(".exe") {
        let mut file = File::open(path)
            .map_err(|e| format!("Failed to open downloaded executable: {e}"))?;
        let mut magic = [0u8; 2];
        file.read_exact(&mut magic)
            .map_err(|_| "Downloaded executable is truncated or unreadable".to_string())?;
        if &magic != b"MZ" {
            return Err(
                "Downloaded executable failed PE header check (expected MZ magic bytes)".to_string(),
            );
        }
    } else if lower.ends_with(".zip") {
        let file = File::open(path)
            .map_err(|e| format!("Failed to open downloaded ZIP archive: {e}"))?;
        let mut archive = zip::ZipArchive::new(file)
            .map_err(|e| format!("Downloaded update ZIP archive is invalid: {e}"))?;
        for idx in 0..archive.len() {
            let entry = archive
                .by_index(idx)
                .map_err(|e| format!("Failed to inspect ZIP entry #{idx}: {e}"))?;
            if entry.enclosed_name().is_none() {
                return Err(format!(
                    "Unsafe path detected inside update archive: {}",
                    entry.name()
                ));
            }
        }
    }
    Ok(())
}

fn path_is_within_dir(base_dir: &Path, candidate: &Path) -> bool {
    let Ok(canon_base) = dunce::canonicalize(base_dir) else {
        return false;
    };
    let Ok(canon_candidate) = dunce::canonicalize(candidate) else {
        return false;
    };
    canon_candidate.starts_with(&canon_base)
}

fn resolve_update_mirror_base(api_base: &str, repo: &str) -> Option<String> {
    if let Ok(raw) = std::env::var("FLINT_UPDATE_MIRROR_BASE") {
        let trimmed = raw.trim().trim_end_matches('/');
        return (!trimmed.is_empty()).then(|| trimmed.to_string());
    }
    if repo.trim().eq_ignore_ascii_case(DEFAULT_APP_UPDATE_REPO)
        && api_base
            .trim()
            .trim_end_matches('/')
            .eq_ignore_ascii_case(DEFAULT_GITHUB_API_BASE)
    {
        Some(DEFAULT_APP_UPDATE_MIRROR_BASE.to_string())
    } else {
        None
    }
}

fn is_safe_url_path_segment(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty()
        && trimmed != "."
        && trimmed != ".."
        && !trimmed.contains('/')
        && !trimmed.contains('\\')
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn build_electron_asset_download_candidates(
    release: &RemoteReleaseInfoDto,
    mirror_base: Option<&str>,
) -> Vec<String> {
    let mut urls = Vec::with_capacity(2);
    if let Some(base) = mirror_base.map(|s| s.trim().trim_end_matches('/')).filter(|s| !s.is_empty()) {
        if is_safe_url_path_segment(&release.tag_name) && is_safe_url_path_segment(&release.asset_name) {
            let mirror_url = format!("{base}/{}/{}", release.tag_name.trim(), release.asset_name.trim());
            if mirror_url != release.asset_url {
                urls.push(mirror_url);
            }
        }
    }
    urls.push(release.asset_url.clone());
    urls
}

fn build_checksum_candidates(
    release: &RemoteReleaseInfoDto,
    mirror_base: Option<&str>,
) -> Vec<String> {
    let mut urls = Vec::with_capacity(2);
    if let Some(checksums_url) = release.checksums_url.as_deref() {
        urls.push(checksums_url.to_string());
    }
    if let Some(base) = mirror_base.map(|s| s.trim().trim_end_matches('/')).filter(|s| !s.is_empty()) {
        if is_safe_url_path_segment(&release.tag_name) {
            let checksum_filename = release
                .checksums_url
                .as_deref()
                .and_then(|u| u.rsplit('/').next())
                .map(str::trim)
                .filter(|name| !name.is_empty() && is_safe_url_path_segment(name))
                .unwrap_or("SHA256SUMS.txt");
            let mirror_url = format!("{base}/{}/{checksum_filename}", release.tag_name.trim());
            if !urls.iter().any(|u| u == &mirror_url) {
                urls.push(mirror_url);
            }
        }
    }
    urls
}

fn normalize_install_dir_for_compare(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches(['\\', '/']);
    let stripped = strip_windows_verbatim(PathBuf::from(trimmed));
    let mut normalized = stripped.trim().trim_end_matches(['\\', '/']);
    // macOS handoff waiter records `$TARGET_APP` (e.g. `/Applications/Flint.app`) while
    // `resolve_electron_install_dir` resolves `<bundle>/Contents/Resources/bin` to `<bundle>/Contents`.
    if let Some(prefix) = normalized
        .strip_suffix("/Contents")
        .or_else(|| normalized.strip_suffix("/contents"))
        .or_else(|| normalized.strip_suffix("\\Contents"))
        .or_else(|| normalized.strip_suffix("\\contents"))
    {
        if prefix.to_ascii_lowercase().ends_with(".app") {
            normalized = prefix;
        }
    }
    if cfg!(windows) {
        normalized.replace('/', "\\").to_ascii_lowercase()
    } else {
        normalized.to_string()
    }
}

fn read_applied_update_release_tag(
    stage_root: &Path,
    install_dir: &Path,
    app_version: &str,
) -> Option<String> {
    let receipt_path = stage_root.join("applied-update.json");
    if !receipt_path.is_file() {
        return None;
    }
    let json = read_json_file_best_effort(&receipt_path)?;
    let release_tag = non_empty_json_str(&json, &["releaseTag", "release_tag"])?;
    let (local_ver, receipt_ver) = (
        ParsedUpdateReleaseTag::parse(app_version)?,
        ParsedUpdateReleaseTag::parse(&release_tag)?,
    );
    if (local_ver.major, local_ver.minor, local_ver.patch)
        != (receipt_ver.major, receipt_ver.minor, receipt_ver.patch)
    {
        let _ = fs::remove_file(&receipt_path);
        return None;
    }
    if let Some(receipt_dir) = non_empty_json_str(&json, &["installDir", "install_dir"]) {
        let current_dir = install_dir.to_string_lossy();
        if !current_dir.trim().is_empty()
            && normalize_install_dir_for_compare(&receipt_dir)
                != normalize_install_dir_for_compare(&current_dir)
        {
            return None;
        }
    }
    Some(release_tag)
}

fn is_staged_update_already_installed(
    staged: &Value,
    installed_release_tag: Option<&str>,
    app_version: &str,
) -> bool {
    let Some(staged_tag) = staged
        .get("releaseTag")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return false;
    };
    if let Some(installed) = installed_release_tag.map(str::trim).filter(|s| !s.is_empty()) {
        return !is_remote_release_newer(Some(installed), staged_tag);
    }
    // Without an installed releaseTag (e.g. a build whose version.json only carries
    // a bare semver like "1.3.5"), fall back to the same semver comparison used by
    // is_newer_tag so already-installed builds do not loop on a leftover staged package.
    ParsedUpdateReleaseTag::parse(app_version)
        .zip(ParsedUpdateReleaseTag::parse(staged_tag))
        .is_some_and(|(local, staged_ver)| staged_ver <= local)
}

fn inspect_staged_electron_update(stage_root: &Path) -> Option<Value> {
    let stage_dir = stage_root.join("staged");
    let manifest_path = stage_dir.join("staged-update.json");
    if !manifest_path.is_file() {
        return None;
    }
    let raw = fs::read_to_string(&manifest_path).ok()?;
    let manifest: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()?;
    let asset_path_str = manifest.get("assetPath")?.as_str()?;
    let asset_path = Path::new(asset_path_str);
    if !asset_path.is_file() || !path_is_within_dir(&stage_dir, asset_path) {
        return None;
    }
    let expected_bytes = manifest.get("binaryBytes")?.as_u64()?;
    let actual_bytes = fs::metadata(asset_path).ok()?.len();
    if actual_bytes == 0 || actual_bytes != expected_bytes {
        return None;
    }
    Some(manifest)
}

fn is_portable_self_replace_supported() -> bool {
    if !cfg!(windows) {
        return false;
    }
    let Some(raw) = std::env::var_os("PORTABLE_EXECUTABLE_FILE") else {
        return false;
    };
    let path = PathBuf::from(raw);
    if !path.is_absolute() || !path.is_file() {
        return false;
    }
    let is_exe = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"));
    if !is_exe {
        return false;
    }
    path.parent().is_some_and(is_update_dir_writable)
}

fn resolve_runtime_apply_mode(artifact_kind: &str, default_mode: &'static str) -> &'static str {
    if artifact_kind == "portable-exe" && is_portable_self_replace_supported() {
        "replace-portable"
    } else {
        default_mode
    }
}

fn revalidate_staged_update_for_apply(stage_root: &Path, staged: &Value) -> Result<Value, String> {
    if staged["checksumVerified"].as_bool() != Some(true) {
        return Err("No publisher checksum for this update; use the release page".into());
    }
    let stage_dir = stage_root.join("staged");
    let asset_path_str = staged
        .get("assetPath")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "Staged update manifest is missing assetPath".to_string())?;
    let name = sanitize_update_asset_filename(staged["assetName"].as_str().ok_or("Missing asset name")?)?;
    let asset_path = Path::new(asset_path_str);
    if asset_path != Path::new(&strip_windows_verbatim(stage_dir.join(&name))) {
        return Err("Staged filename does not match verified package".into());
    }
    if !asset_path.is_file() {
        return Err(format!(
            "Staged update file no longer exists: {}",
            asset_path.display()
        ));
    }
    if !path_is_within_dir(&stage_dir, asset_path) {
        return Err("Staged update file path escapes the update staging directory".to_string());
    }
    let expected_sha = staged
        .get("binarySha256")
        .and_then(Value::as_str)
        .filter(|s| s.len() == 64)
        .ok_or_else(|| "Staged update manifest is missing valid binarySha256".to_string())?;
    let (actual_sha, actual_bytes) = file_sha256_and_size(asset_path)?;
    if !actual_sha.eq_ignore_ascii_case(expected_sha) {
        return Err(format!(
            "Staged update integrity check failed (expected SHA-256 {expected_sha}, got {actual_sha})"
        ));
    }
    if let Some(expected_bytes) = staged.get("binaryBytes").and_then(Value::as_u64) {
        if actual_bytes != expected_bytes {
            return Err(format!(
                "Staged update size mismatch (expected {expected_bytes} bytes, got {actual_bytes})"
            ));
        }
    }
    let mut verified = staged.clone();
    let (kind, default_mode) = classify_update_artifact(&name);
    let mode = resolve_runtime_apply_mode(kind, default_mode);
    verified["stageDir"] = Value::String(strip_windows_verbatim(stage_dir));
    verified["artifactKind"] = kind.into();
    verified["applyMode"] = mode.into();
    Ok(verified)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppUpdateRuntimeState {
    current_version: String,
    installed_release_tag: Option<String>,
    installed_git_head: Option<String>,
    installed_frontend_revision: Option<String>,
    install_mode: Option<String>,
    install_dir: String,
    #[serde(skip)]
    stage_root: PathBuf,
    can_self_update: bool,
    repo: String,
    api_base: String,
    staged: Option<Value>,
    latest_release: Option<Value>,
    update_available: bool,
    download_phase: String,
    download_release_tag: Option<String>,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    percent: Option<f64>,
    download_error: Option<String>,
    last_checked_at_utc: Option<String>,
    #[serde(skip)]
    in_flight_tag: Option<String>,
    #[serde(skip)]
    download_task_id: Option<String>,
    #[serde(skip)]
    verified_slot: Option<Value>,
    #[serde(skip)]
    cancel_download: Option<tokio_util::sync::CancellationToken>,
}

impl AppUpdateRuntimeState {
    fn new(app_version: &str, install_dir: String, base_dir: &Path) -> Self {
        let mut installed = detect_installed_release_metadata(Path::new(&install_dir), app_version);
        let repo = std::env::var("FLINT_UPDATE_REPO")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| DEFAULT_APP_UPDATE_REPO.to_string());
        let api_base = std::env::var("FLINT_UPDATE_API_BASE")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| DEFAULT_GITHUB_API_BASE.to_string());
        let stage_root = base_dir.join("updates");
        let install_mode = installed.install_mode.or_else(|| {
            // electron-builder's portable launcher supplies this to its children.
            (cfg!(windows) && std::env::var_os("PORTABLE_EXECUTABLE_FILE").is_some_and(|v| !v.is_empty()))
                .then(|| "portable".to_string())
        });
        let is_unpacked_direct = install_mode.as_deref() == Some("unpacked-direct");
        if !is_unpacked_direct && installed.release_tag.is_none() {
            installed.release_tag =
                read_applied_update_release_tag(&stage_root, Path::new(&install_dir), app_version);
        }
        let can_self_update = !is_unpacked_direct && is_update_dir_writable(&stage_root);
        let staged = if is_unpacked_direct {
            None
        } else {
            inspect_staged_electron_update(&stage_root).and_then(|mut manifest| {
                if is_staged_update_already_installed(
                    &manifest,
                    installed.release_tag.as_deref(),
                    app_version,
                ) {
                    // The staged package is already installed (or older than the running build);
                    // remove it so restart never loops back into "update ready to install".
                    let _ = fs::remove_dir_all(stage_root.join("staged"));
                    None
                } else {
                    if let Some(asset_name) = manifest.get("assetName").and_then(Value::as_str) {
                        let (kind, default_mode) = classify_update_artifact(asset_name);
                        manifest["artifactKind"] = kind.into();
                        manifest["applyMode"] = resolve_runtime_apply_mode(kind, default_mode).into();
                    }
                    Some(manifest)
                }
            })
        };
        let update_available = staged.is_some();
        Self {
            current_version: app_version.to_string(),
            installed_release_tag: installed.release_tag,
            installed_git_head: installed.git_head,
            installed_frontend_revision: installed.frontend_revision,
            install_mode,
            install_dir,
            stage_root,
            can_self_update,
            repo,
            api_base,
            staged,
            latest_release: None,
            update_available,
            download_phase: "idle".to_string(),
            download_release_tag: None,
            downloaded_bytes: 0,
            total_bytes: None,
            percent: None,
            download_error: None,
            last_checked_at_utc: None,
            in_flight_tag: None,
            download_task_id: None,
            verified_slot: None,
            cancel_download: None,
        }
    }

    fn is_newer_tag(&self, remote: &str) -> bool {
        // Without a known tag only offer automatic upgrades proven newer than the
        // local base version. The UI still exposes ambiguous same-base previews.
        if let Some(installed) = self.installed_release_tag.as_deref() {
            return is_remote_release_newer(Some(installed), remote);
        }
        ParsedUpdateReleaseTag::parse(&self.current_version)
            .zip(ParsedUpdateReleaseTag::parse(remote))
            .is_some_and(|(local, release)| release > local)
    }

    fn to_status_json(&self) -> Value {
        serde_json::json!({
            "currentVersion": self.current_version,
            "installedReleaseTag": self.installed_release_tag,
            "installedGitHead": self.installed_git_head,
            "installedFrontendRevision": self.installed_frontend_revision,
            "installDir": self.install_dir,
            "canSelfUpdate": self.can_self_update,
            "repo": self.repo,
            "staged": self.staged,
            "latestRelease": self.latest_release,
            "updateAvailable": self.update_available,
            "download": {
                "taskId": self.download_task_id,
                "phase": self.download_phase,
                "releaseTag": self.download_release_tag,
                "downloadedBytes": self.downloaded_bytes,
                "totalBytes": self.total_bytes,
                "percent": self.percent,
                "error": self.download_error,
            },
            "lastCheckedAtUtc": self.last_checked_at_utc,
        })
    }
}

async fn refetch_staged_publisher_digest_with_mirror(
    api_base: &str,
    repo: &str,
    version: &str,
    tag: &str,
    asset_name: &str,
    portable: bool,
    mirror_base: Option<&str>,
) -> Result<String, String> {
    let release = fetch_github_release_for_tag(api_base, repo, version, Some(tag), portable)
        .await?
        .filter(|r| r.asset_name == asset_name)
        .ok_or_else(|| "Publisher package unavailable".to_string())?;
    let client = build_updater_http_client(version, Some(Duration::from_secs(12)))?;
    publisher_digest_with_mirror(&client, &release, mirror_base).await
}

async fn publisher_digest_with_mirror(
    client: &reqwest::Client,
    release: &RemoteReleaseInfoDto,
    mirror_base: Option<&str>,
) -> Result<String, String> {
    // 1. Require publisher SHA256SUMS.txt before downloading the binary.
    // Prefer the GitHub publisher URL directly; if unreachable, fall back to the official mirror
    // only when explicitly configured/eligible.
    let candidates = build_checksum_candidates(release, mirror_base);
    if candidates.is_empty() {
        return Err("No publisher checksum manifest. Open the release page to download manually.".into());
    }
    let mut last_err = String::new();
    for checksums_url in candidates {
        let resp = match client.get(&checksums_url).send().await {
            Ok(resp) => resp,
            Err(e) => {
                last_err = format!("Failed to fetch SHA256SUMS.txt: {e}");
                continue;
            }
        };
        // A published manifest is a verification promise for the selected asset.
        // Never fall through to unchecked staging if it is unavailable or incomplete.
        if !resp.status().is_success() {
            last_err = format!(
                "SHA256SUMS.txt returned HTTP {}. Open the release page to verify the package manually.",
                resp.status()
            );
            continue;
        }
        let text = match resp.text().await {
            Ok(text) => text,
            Err(e) => {
                last_err = format!("Failed to read SHA256SUMS.txt: {e}");
                continue;
            }
        };
        return parse_sha256_for_asset(&text, &release.asset_name).ok_or_else(|| {
            format!(
                "SHA256SUMS.txt has no valid entry for '{}'. Open the release page to verify the package manually.",
                release.asset_name
            )
        });
    }
    Err(last_err)
}

async fn download_verify_and_stage_electron_update(
    store: &InfraExtStore,
    events: &DaemonEventBus,
    stage_root: &Path,
    release: &RemoteReleaseInfoDto,
    app_version: &str,
) -> Result<Value, String> {
    let (api_base, repo) = {
        let guard = store.app_update.lock().await;
        (guard.api_base.clone(), guard.repo.clone())
    };
    let mirror_base = resolve_update_mirror_base(&api_base, &repo);
    download_verify_and_stage_electron_update_with_mirror(
        store,
        events,
        stage_root,
        release,
        app_version,
        mirror_base.as_deref(),
    )
    .await
}

async fn download_verify_and_stage_electron_update_with_mirror(
    store: &InfraExtStore,
    events: &DaemonEventBus,
    stage_root: &Path,
    release: &RemoteReleaseInfoDto,
    app_version: &str,
    mirror_base: Option<&str>,
) -> Result<Value, String> {
    let client = build_updater_http_client(app_version, None)?;
    let safe_asset_name = sanitize_update_asset_filename(&release.asset_name)?;

    let expected_sha256 = publisher_digest_with_mirror(&client, release, mirror_base).await?;

    fs::create_dir_all(stage_root)
        .map_err(|e| format!("Failed to create update staging root: {e}"))?;
    let temp_part = stage_root.join(format!(
        "_download-{}-{}.part",
        std::process::id(),
        Uuid::new_v4().simple()
    ));

    // Dropping the future on cancellation also removes its partial download.
    struct TempDownload(PathBuf);
    impl Drop for TempDownload {
        fn drop(&mut self) { let _ = fs::remove_file(&self.0); }
    }
    let _temp_cleanup = TempDownload(temp_part.clone());

    // 2. Stream release asset to disk while hashing incrementally.
    // Prefer the official site mirror (when eligible) and fall back cleanly to GitHub direct.
    let candidates = build_electron_asset_download_candidates(release, mirror_base);
    let mut downloaded = 0u64;
    let mut total_bytes: Option<u64> = None;
    let mut last_err = String::new();
    let mut succeeded = false;

    for (idx, candidate_url) in candidates.iter().enumerate() {
        if idx > 0 {
            let _ = fs::remove_file(&temp_part);
            let progress = {
                let mut guard = store.app_update.lock().await;
                guard.download_phase = "downloading".to_string();
                guard.downloaded_bytes = 0;
                guard.total_bytes = (release.asset_size > 0).then_some(release.asset_size);
                guard.percent = Some(0.0);
                guard.to_status_json()["download"].clone()
            };
            events.emit(APP_UPDATE_PROGRESS_EVENT, progress);
        }

        let response = match client.get(candidate_url).send().await {
            Ok(resp) => resp,
            Err(e) => {
                last_err = format!("Failed to download update asset '{}': {e}", release.asset_name);
                continue;
            }
        };
        if !response.status().is_success() {
            last_err = format!(
                "Update download failed with HTTP {} for '{}'",
                response.status().as_u16(),
                release.asset_name
            );
            continue;
        }

        let candidate_total = response
            .content_length()
            .or_else(|| (release.asset_size > 0).then_some(release.asset_size));
        let mut out_file = match File::create(&temp_part) {
            Ok(f) => f,
            Err(e) => {
                last_err = format!("Failed to create temporary update file: {e}");
                continue;
            }
        };
        let mut hasher = Sha256::new();
        let mut candidate_downloaded = 0u64;
        let mut last_percent = 0u8;
        let mut last_emit = tokio::time::Instant::now();
        let mut stream = response.bytes_stream();
        let mut stream_err: Option<String> = None;

        while let Some(chunk_res) = stream.next().await {
            let chunk = match chunk_res {
                Ok(c) => c,
                Err(e) => {
                    stream_err = Some(format!("Update download stream interrupted: {e}"));
                    break;
                }
            };
            if let Err(e) = out_file.write_all(&chunk) {
                stream_err = Some(format!("Failed writing downloaded update asset: {e}"));
                break;
            }
            hasher.update(&chunk);
            candidate_downloaded += chunk.len() as u64;

            let percent = candidate_total
                .filter(|t| *t > 0)
                .map(|t| ((candidate_downloaded.saturating_mul(100)) / t).min(100) as u8);
            if percent.unwrap_or(0) >= last_percent.saturating_add(2)
                || candidate_downloaded == candidate_total.unwrap_or(0)
                || last_emit.elapsed() >= Duration::from_millis(300)
            {
                last_percent = percent.unwrap_or(last_percent);
                last_emit = tokio::time::Instant::now();
                let progress = {
                    let mut guard = store.app_update.lock().await;
                    guard.downloaded_bytes = candidate_downloaded;
                    guard.total_bytes = candidate_total;
                    guard.percent = percent.map(f64::from);
                    guard.to_status_json()["download"].clone()
                };
                events.emit(APP_UPDATE_PROGRESS_EVENT, progress);
            }
        }
        if let Some(err) = stream_err {
            drop(out_file);
            let _ = fs::remove_file(&temp_part);
            last_err = err;
            continue;
        }
        if let Err(e) = out_file.flush() {
            drop(out_file);
            let _ = fs::remove_file(&temp_part);
            last_err = format!("Failed flushing downloaded update asset: {e}");
            continue;
        }
        drop(out_file);

        // 3. Verify SHA-256 checksum & artifact header safety.
        {
            let progress = {
                let mut guard = store.app_update.lock().await;
                guard.download_phase = "verifying".to_string();
                guard.downloaded_bytes = candidate_downloaded;
                guard.total_bytes = candidate_total.or(Some(candidate_downloaded));
                guard.percent = Some(100.0);
                guard.to_status_json()["download"].clone()
            };
            events.emit(APP_UPDATE_PROGRESS_EVENT, progress);
        }

        let actual_sha256 = format!("{:x}", hasher.finalize());
        if !actual_sha256.eq_ignore_ascii_case(&expected_sha256) {
            let _ = fs::remove_file(&temp_part);
            last_err = format!(
                "Downloaded update SHA-256 verification failed (expected {expected_sha256}, got {actual_sha256})"
            );
            continue;
        }

        if let Err(err) = validate_downloaded_artifact_file(&temp_part, &safe_asset_name) {
            let _ = fs::remove_file(&temp_part);
            last_err = err;
            continue;
        }

        downloaded = candidate_downloaded;
        total_bytes = candidate_total;
        succeeded = true;
        break;
    }

    if !succeeded {
        return Err(last_err);
    }
    let _ = total_bytes;
    let actual_sha256 = expected_sha256.to_ascii_lowercase();

    // 4. Atomically move into `<stage_root>/staged` with manifest.
    let stage_tmp = stage_root.join(format!("staged.tmp-{}", Uuid::new_v4().simple()));
    let stage_dir = stage_root.join("staged");
    fs::create_dir_all(&stage_tmp)
        .map_err(|e| format!("Failed to create temporary update stage dir: {e}"))?;

    let staged_asset_tmp = stage_tmp.join(&safe_asset_name);
    if let Err(err) = fs::rename(&temp_part, &staged_asset_tmp) {
        let copy_res = fs::copy(&temp_part, &staged_asset_tmp)
            .map(|_| ())
            .map_err(|e| format!("Failed to stage downloaded update ({err}; copy failed: {e})"));
        let _ = fs::remove_file(&temp_part);
        if let Err(copy_err) = copy_res {
            let _ = fs::remove_dir_all(&stage_tmp);
            return Err(copy_err);
        }
    }

    let final_stage_dir_display = strip_windows_verbatim(stage_dir.clone());
    let final_asset_path_display = strip_windows_verbatim(stage_dir.join(&safe_asset_name));
    let (artifact_kind, default_apply_mode) = classify_update_artifact(&safe_asset_name);
    let apply_mode = resolve_runtime_apply_mode(artifact_kind, default_apply_mode);
    let staged_manifest = serde_json::json!({
        "stageDir": final_stage_dir_display,
        "source": "github",
        "releaseTag": release.tag_name,
        "sourceRevision": release.tag_name,
        "frontendRevision": Value::Null,
        "binarySha256": actual_sha256,
        "binaryBytes": downloaded,
        "stagedAtUtc": now_iso_utc(),
        "assetName": safe_asset_name,
        "assetPath": final_asset_path_display,
        "artifactKind": artifact_kind,
        "applyMode": apply_mode,
        "checksumVerified": true,
        "releaseUrl": release.html_url,
    });
    let manifest_bytes = serde_json::to_string_pretty(&staged_manifest)
        .map_err(|e| format!("Failed to serialize staged update manifest: {e}"))?;
    if let Err(err) = fs::write(stage_tmp.join("staged-update.json"), format!("{manifest_bytes}\n")) {
        let _ = fs::remove_dir_all(&stage_tmp);
        return Err(format!("Failed to write staged-update.json: {err}"));
    }

    if stage_dir.exists() {
        fs::remove_dir_all(&stage_dir)
            .map_err(|e| format!("Failed to replace previous staged update directory: {e}"))?;
    }
    if let Err(err) = fs::rename(&stage_tmp, &stage_dir) {
        let _ = fs::remove_dir_all(&stage_tmp);
        return Err(format!("Failed to finalize staged update directory: {err}"));
    }

    Ok(staged_manifest)
}

#[derive(Debug, Clone)]
struct HtmlPreviewBundle {
    root: Arc<flint_host_paths::confined::Directory>,
    entry_relative: String,
    scripts_allowed: bool,
    // A loose file or a page at the workspace root does not grant all subtrees.
    loose_page: bool,
}

fn require_local_html_preview(request: &Value) -> Result<(), String> {
    // A legacy request has no device hints. If supplied, every hint must agree
    // that this daemon owns the file, even for reads using an existing session.
    for (id_key, mode_key) in [
        ("peerDeviceId", "peerDeviceMode"),
        ("peer_device_id", "peer_device_mode"),
    ] {
        let id = &request[id_key];
        let mode = &request[mode_key];
        if (!id.is_null() && id.as_str() != Some("local"))
            || (!mode.is_null() && mode.as_bool() != Some(false))
        {
            return Err("Electron does not support HTML preview for peer devices".into());
        }
    }
    Ok(())
}

fn read_local_html_preview(
    bundle: &HtmlPreviewBundle, relative: &str, metadata_only: bool, offset: u64,
) -> Result<Value, String> {
    use flint_host_paths::confined::validate_relative;
    let path = Path::new(relative);
    validate_relative(path).map_err(|e| e.to_string())?;
    if relative != bundle.entry_relative {
        let web_asset = matches!(path.extension().and_then(|v| v.to_str())
            .unwrap_or("").to_ascii_lowercase().as_str(),
            "css" | "js" | "mjs" | "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "ico" |
            "avif" | "woff" | "woff2" | "ttf" | "otf" | "mp3" | "mp4" | "webm" | "ogg" | "wav");
        let mut parts = path.iter();
        let top = parts.next().and_then(|v| v.to_str()).unwrap_or("");
        if !web_asset || path.iter().any(|p| p.to_string_lossy().starts_with('.')) ||
            (bundle.loose_page && parts.next().is_some() && !matches!(top,
                "assets" | "static" | "css" | "js" | "images" | "img" | "fonts" | "media")) {
            return Err("Forbidden HTML preview resource".into());
        }
    }
    let open = || -> std::io::Result<_> {
        let entry = bundle.root.entry(path)?;
        if metadata_only {
            let meta = entry.metadata()?;
            if !meta.is_file() { return Err(std::io::ErrorKind::NotFound.into()); }
            Ok((meta.len(), meta.modified()?.into_std(), None))
        } else {
            let file = entry.read()?;
            let meta = file.metadata()?;
            Ok((meta.len(), meta.modified()?, Some(file)))
        }
    };
    let (size, modified, file) = match open() {
        Ok(result) => result,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(serde_json::json!({
            "ok": false, "error": {"code": "not_found", "message": "Preview resource not found"}
        })),
        Err(e) => return Err(format!("Forbidden or unreadable preview resource: {e}")),
    };
    let revision = sha256_hex(
        format!(
            "{}\0{size}\0{}",
            relative,
            chrono::DateTime::<Utc>::from(modified)
        )
        .as_bytes(),
    );
    let body = if let Some(mut file) = file {
        let mut data = Vec::new();
        file.read_to_end(&mut data)
            .map_err(|err| format!("Failed to read preview resource: {err}"))?;
        if data.len() as u64 != size {
            return Err("Preview resource changed while reading".into());
        }
        Some(base64_encode(&data[offset.min(size) as usize..]))
    } else { None };
    Ok(serde_json::json!({
        "ok": true,
        "resource": {
            "metadata": {
                "entryPath": bundle.entry_relative,
                "scriptsAllowed": bundle.scripts_allowed,
                "mimeType": mime_type_for_path(path),
                "size": size,
                "revision": revision,
                "source": "local",
            },
            "offset": offset,
            "eof": true,
            "dataBase64": body,
        }
    }))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FrontendUpdateTx {
    transaction_id: String,
    status: String,
    confirmed: bool,
    rolled_back: bool,
    error: Option<String>,
    updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExternalControlGrant {
    id: String,
    name: String,
    workspace_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    token_hash: Option<String>,
    origin: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopExternalControlPersisted {
    enabled: bool,
    port: u16,
    grants: Vec<ExternalControlGrant>,
}

impl Default for DesktopExternalControlPersisted {
    fn default() -> Self {
        Self {
            enabled: false,
            port: 39481,
            grants: Vec::new(),
        }
    }
}

#[derive(Debug)]
struct ControlHostRuntimeState {
    surface_ready: bool,
    creation_api_version: u64,
    pending_control: HashMap<String, tokio::sync::oneshot::Sender<Result<Value, String>>>,
    last_control_results: BoundedLruMap<String, Value>,
    last_ide_results: BoundedLruMap<String, Value>,
}

impl Default for ControlHostRuntimeState {
    fn default() -> Self {
        Self {
            surface_ready: false,
            creation_api_version: 0,
            pending_control: HashMap::new(),
            last_control_results: BoundedLruMap::new(MAX_CONTROL_RESULTS),
            last_ide_results: BoundedLruMap::new(MAX_CONTROL_RESULTS),
        }
    }
}

#[derive(Debug, Clone, Default)]
struct ClipboardImageCache {
    base64: Option<String>,
    mime_type: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartupTraceEventDto {
    trace_id: String,
    phase: String,
    at_ms: u64,
    since_process_start_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    step: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_ms: Option<u64>,
}

// ─── Store ───────────────────────────────────────────────────────────────────

/// Thread-safe local-disk & runtime state backing all extended infrastructure,
/// filesystem, watch, search-stream, ACP, preview, character-pack, and control
/// host commands in `flint-daemon`.
pub struct InfraExtStore {
    base_dir: PathBuf,
    config_store: Arc<ConfigStore>,
    workspace_store: Arc<WorkspaceStore>,
    app_version: &'static str,
    started_at: Instant,
    startup_trace_id: String,
    startup_events: Mutex<Vec<StartupTraceEventDto>>,
    workspace_ext: Mutex<WorkspaceExtPersistedState>,
    downloads: Mutex<HashMap<u32, Arc<std::sync::Mutex<LocalDownloadSink>>>>,
    uploads: Mutex<HashMap<String, Arc<std::sync::Mutex<WorkspaceUploadSink>>>>,
    uploaded_images: Mutex<BoundedLruMap<String, Value>>,
    dropped_files: Mutex<BoundedLruMap<String, Vec<String>>>,
    drop_preview_target: Mutex<Option<Value>>,
    file_watch: Mutex<FileWatchState>,
    search_index: SearchIndexBridge,
    active_searches: Mutex<BoundedLruMap<String, Arc<AtomicBool>>>,
    acp_runtime: Mutex<AcpRuntimeState>,
    acp_live: Arc<AcpLiveCoordinator>,
    upload_scope: String,
    app_update: Mutex<AppUpdateRuntimeState>,
    prevent_sleep: AtomicBool,
    clipboard_image: Mutex<ClipboardImageCache>,
    last_picked_element: Mutex<Option<Value>>,
    html_previews: Mutex<BoundedLruMap<String, HtmlPreviewBundle>>,
    frontend_updates: Mutex<BoundedLruMap<String, FrontendUpdateTx>>,
    control_host: Mutex<ControlHostRuntimeState>,
    external_control: Mutex<DesktopExternalControlPersisted>,
    listener: Mutex<external_listener::Listener>,
}

impl InfraExtStore {
    /// Creates an isolated store rooted at `base_dir` (ideal for hermetic tests
    /// and explicit daemon wiring).
    pub fn new(
        base_dir: PathBuf,
        config_store: Arc<ConfigStore>,
        workspace_store: Arc<WorkspaceStore>,
        app_version: &'static str,
    ) -> Self {
        let workspace_ext = load_json_or_default::<WorkspaceExtPersistedState>(
            &base_dir.join("workspace_ext_state.json"),
        );
        let external_control = load_json_or_default::<DesktopExternalControlPersisted>(
            &base_dir.join("desktop_external_control.json"),
        );
        let trace_id = format!("daemon-{}", Uuid::new_v4().simple());
        let initial_event = StartupTraceEventDto {
            trace_id: trace_id.clone(),
            phase: "daemon_started".to_string(),
            at_ms: 0,
            since_process_start_ms: 0,
            category: Some("daemon".to_string()),
            step: Some("infra_ext_init".to_string()),
            command: None,
            target: None,
            duration_ms: Some(0),
        };
        let install_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(resolve_electron_install_dir))
            .map(strip_windows_verbatim)
            .unwrap_or_else(|| strip_windows_verbatim(base_dir.clone()));

        let app_update = AppUpdateRuntimeState::new(app_version, install_dir, &base_dir);
        Self {
            base_dir,
            config_store,
            workspace_store,
            app_version,
            started_at: Instant::now(),
            startup_trace_id: trace_id,
            startup_events: Mutex::new(vec![initial_event]),
            workspace_ext: Mutex::new(workspace_ext),
            downloads: Mutex::new(HashMap::new()),
            uploads: Mutex::new(HashMap::new()),
            uploaded_images: Mutex::new(BoundedLruMap::new(MAX_UPLOADED_IMAGES)),
            dropped_files: Mutex::new(BoundedLruMap::new(MAX_DROPPED_FILES)),
            drop_preview_target: Mutex::new(None),
            file_watch: Mutex::new(FileWatchState::new()),
            search_index: SearchIndexBridge::new(),
            active_searches: Mutex::new(BoundedLruMap::new(MAX_ACTIVE_SEARCHES)),
            acp_runtime: Mutex::new(AcpRuntimeState::default()),
            acp_live: Arc::new(AcpLiveCoordinator::new()),
            upload_scope: Uuid::new_v4().to_string(),
            app_update: Mutex::new(app_update),
            prevent_sleep: AtomicBool::new(false),
            clipboard_image: Mutex::new(ClipboardImageCache::default()),
            last_picked_element: Mutex::new(None),
            html_previews: Mutex::new(BoundedLruMap::new(MAX_HTML_PREVIEWS)),
            frontend_updates: Mutex::new(BoundedLruMap::new(MAX_FRONTEND_UPDATES)),
            control_host: Mutex::new(ControlHostRuntimeState::default()),
            external_control: Mutex::new(external_control),
            listener: Mutex::default(),
        }
    }

    /// Signals an active search stream to cancel early if still running.
    pub async fn cancel_search_stream(&self, search_id: &str) -> bool {
        let guard = self.active_searches.lock().await;
        if let Some(flag) = guard.get(search_id) {
            flag.store(true, Ordering::Relaxed);
            true
        } else {
            false
        }
    }

    /// Gracefully stops all live ACP child processes and drops the active
    /// `notify` filesystem watcher on daemon shutdown.
    pub(crate) async fn restore_external_listener(self: &Arc<Self>) {
        let settings = self.external_control.lock().await;
        self.listener.lock().await.reconcile(self, &settings, false).await;
    }

    pub async fn shutdown_all(&self) {
        if let Err(e) = openbitfun_core::service::filesystem::upload::retire_account_uploads(&self.upload_scope).await {
            log::warn!("Unable to retire workspace uploads: {e}");
        }
        self.listener.lock().await.stop().await;
        if let Some(cancel) = &self.app_update.lock().await.cancel_download { cancel.cancel(); }

        // 1. Stop filesystem watcher & debounce task.
        {
            let mut watch_guard = self.file_watch.lock().await;
            watch_guard.watches.clear();
            watch_guard.shutdown_watcher();
        }

        // 1b. Shut down any managed flashgrep workspace search daemons.
        self.search_index.shutdown().await;

        // 2. Kill all live ACP client subprocesses & fail pending waiters.
        let client_ids: Vec<String> = self
            .acp_live
            .live_clients
            .iter()
            .map(|entry| entry.key().clone())
            .collect();
        for client_id in client_ids {
            if let Some((_, client)) = self.acp_live.live_clients.remove(&client_id) {
                client.shutdown("Daemon shutting down").await;
            }
            cancel_pending_permissions_for_client(&self.acp_live, &client_id);
        }

        let mut rt = self.acp_runtime.lock().await;
        for status in rt.client_statuses.values_mut() {
            *status = "stopped".to_string();
        }
        for session in rt.sessions.values_mut() {
            if let Some(turn_id) = session.active_turn_id.take() {
                session.cancelled_turns.insert(turn_id);
            }
        }
    }

    /// Creates a store rooted at `FLINT_DATA_DIR` / OS default data directory.
    pub fn from_env(
        config_store: Arc<ConfigStore>,
        workspace_store: Arc<WorkspaceStore>,
        app_version: &'static str,
    ) -> Self {
        Self::new(
            resolve_flint_data_dir(),
            config_store,
            workspace_store,
            app_version,
        )
    }

    pub fn base_dir(&self) -> &Path {
        &self.base_dir
    }

    pub fn acp_config_path(&self) -> PathBuf {
        self.base_dir.join("acp_config.json")
    }

    pub fn acp_model_catalog_cache_path(&self) -> PathBuf {
        self.base_dir.join("data").join("acp_model_catalog_cache.json")
    }

    pub fn character_packs_dir(&self) -> PathBuf {
        self.base_dir.join("character_packs")
    }

    pub(crate) fn workspace_store(&self) -> Arc<WorkspaceStore> {
        Arc::clone(&self.workspace_store)
    }

    fn workspace_icons_dir(&self) -> PathBuf {
        self.base_dir.join("workspace_icons")
    }

    fn workspace_ext_state_path(&self) -> PathBuf {
        self.base_dir.join("workspace_ext_state.json")
    }

    fn external_control_path(&self) -> PathBuf {
        self.base_dir.join("desktop_external_control.json")
    }

    async fn is_remote_workspace_id(&self, workspace_id: Option<&str>) -> bool {
        let Some(ws_id) = workspace_id.map(str::trim).filter(|s| !s.is_empty()) else {
            return false;
        };
        if self
            .workspace_ext
            .lock()
            .await
            .remote_workspaces
            .contains_key(ws_id)
        {
            return true;
        }
        false
    }

    /// 破坏性人设重置专用的严格工作区解析：
    /// 显式传入非空 workspaceId 但查找不到时必须报错，严禁回退到当前活跃工作区或 workspacePath。
    async fn resolve_workspace_root_strict(
        &self,
        workspace_id: Option<&str>,
        workspace_path: Option<&str>,
    ) -> Result<PathBuf, String> {
        if let Some(ws_id) = workspace_id.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(root) = self.workspace_store.get_workspace_root(ws_id).await {
                return Ok(root);
            }
            return Err(format!(
                "Workspace not found for destructive persona reset: '{ws_id}'"
            ));
        }
        if let Some(ws_path) = workspace_path.map(str::trim).filter(|s| !s.is_empty()) {
            return Ok(PathBuf::from(ws_path));
        }
        Err(
            "Destructive persona reset requires an explicit 'workspaceId' or 'workspacePath'"
                .to_string(),
        )
    }

    async fn resolve_workspace_root(
        &self,
        workspace_id: Option<&str>,
        workspace_path: Option<&str>,
    ) -> Result<PathBuf, String> {
        if let Some(ws_id) = workspace_id.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(root) = self.workspace_store.get_workspace_root(ws_id).await {
                return Ok(root);
            }
            let guard = self.workspace_ext.lock().await;
            if let Some(remote) = guard.remote_workspaces.get(ws_id) {
                if let Some(root) = remote.get("rootPath").and_then(Value::as_str) {
                    return Ok(PathBuf::from(root));
                }
            }
        }
        if let Some(ws_path) = workspace_path.map(str::trim).filter(|s| !s.is_empty()) {
            return Ok(PathBuf::from(ws_path));
        }
        if let Some(active) = self.workspace_store.get_active().await {
            return Ok(PathBuf::from(active.root_path));
        }
        Err("Unable to resolve workspace root: provide 'workspaceId' or 'workspacePath'".to_string())
    }

    async fn preview_bundle(&self, req: &Value, scripts_allowed: bool) -> Result<HtmlPreviewBundle, String> {
        let id = param_str(req, &["workspaceId", "workspace_id"]);
        if self.is_remote_workspace_id(id).await {
            return Err("Remote workspace HTML preview requires a remote resource provider".into());
        }
        let workspace = if let Some(id) = id {
            let ws = self.workspace_store.find_workspace_any(id).await.ok_or("Unknown preview workspace")?;
            if ws.has_remote_identity() { return Err("Remote HTML preview requires a remote resource provider".into()); }
            Some(PathBuf::from(ws.root_path))
        } else {
            param_str(req, &["workspacePath", "workspace_path"]).map(PathBuf::from)
        };
        let path = Path::new(param_str(req, &["filePath", "file_path", "path"]).ok_or("Missing preview filePath")?);
        let path = if path.is_absolute() { path.to_owned() } else {
            flint_host_paths::confined::validate_relative(path).map_err(|e| e.to_string())?;
            workspace.as_ref().ok_or("Missing preview workspace")?.join(path)
        };
        if workspace.as_ref().is_some_and(|root| !path.starts_with(root)) {
            return Err("Preview entry outside workspace".into());
        }
        tokio::task::spawn_blocking(move || {
            let parent = path.parent().ok_or("Invalid preview entry")?;
            let root = flint_host_paths::confined::Directory::open(parent).map_err(|e| e.to_string())?;
            let name = path.file_name().and_then(|v| v.to_str()).ok_or("Invalid preview filename")?;
            if !matches!(path.extension().and_then(|v| v.to_str()).unwrap_or("").to_ascii_lowercase().as_str(), "html" | "htm")
                || !root.entry(Path::new(name)).and_then(|entry| entry.metadata()).map_err(|e| e.to_string())?.is_file() {
                return Err("Invalid HTML preview entry".into());
            }
            Ok(HtmlPreviewBundle { root: Arc::new(root), entry_relative: name.into(), scripts_allowed,
                loose_page: workspace.as_deref().is_none_or(|ws| ws == parent) })
        }).await.map_err(|e| format!("Preview open task failed: {e}"))?
    }

    async fn resolve_operand_path(
        &self,
        raw_path: &str,
        workspace_id: Option<&str>,
        workspace_path: Option<&str>,
    ) -> Result<PathBuf, String> {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            return Err("Path must not be empty".to_string());
        }
        let candidate = PathBuf::from(trimmed);
        if candidate.is_absolute() {
            return Ok(candidate);
        }
        if let Some(ws_id) = workspace_id.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(root) = self.workspace_store.get_workspace_root(ws_id).await {
                return Ok(root.join(candidate));
            }
        }
        if let Some(ws_path) = workspace_path.map(str::trim).filter(|s| !s.is_empty()) {
            return Ok(PathBuf::from(ws_path).join(candidate));
        }
        Ok(candidate)
    }
}

fn load_json_or_default<T: for<'de> Deserialize<'de> + Default>(path: &Path) -> T {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<T>(&raw).ok())
        .unwrap_or_default()
}

// ─── Section 1 Implementations: Workspace & FS Extras ────────────────────────

fn load_workspace_icon(store: &InfraExtStore, workspace_id: &str) -> WorkspaceIconSnapshot {
    let file = store
        .workspace_icons_dir()
        .join(format!("{}.json", sanitize_id(workspace_id)));
    fs::read_to_string(&file)
        .ok()
        .and_then(|raw| serde_json::from_str::<WorkspaceIconSnapshot>(&raw).ok())
        .unwrap_or_else(|| WorkspaceIconSnapshot::default_for(workspace_id))
}

fn save_workspace_icon(
    store: &InfraExtStore,
    snapshot: &WorkspaceIconSnapshot,
) -> Result<(), String> {
    let file = store
        .workspace_icons_dir()
        .join(format!("{}.json", sanitize_id(&snapshot.workspace_id)));
    let value = serde_json::to_value(snapshot)
        .map_err(|e| format!("Failed to serialize workspace icon: {e}"))?;
    atomic_write_json(&file, &value)
}

fn handle_set_workspace_icon(
    store: &InfraExtStore,
    req: &Value,
    events: &DaemonEventBus,
) -> Result<Value, String> {
    let workspace_id = param_str(req, &["workspaceId", "workspace_id"])
        .ok_or_else(|| "Missing 'workspaceId' parameter".to_string())?;
    let expected_revision = param_u64(req, &["expectedRevision", "expected_revision"]);
    let icon_input = req
        .get("icon")
        .filter(|v| v.is_object())
        .ok_or_else(|| "Missing 'icon' parameter".to_string())?;

    let mut current = load_workspace_icon(store, workspace_id);
    if let Some(expected) = expected_revision {
        if current.icon.revision != expected {
            return Err(format!(
                "Workspace icon revision conflict: expected {expected}, actual {}",
                current.icon.revision
            ));
        }
    }

    let kind = param_str(icon_input, &["kind"]).unwrap_or("default");
    match kind {
        "reset" => {
            let next_rev = current.icon.revision.saturating_add(1);
            current = WorkspaceIconSnapshot::default_for(workspace_id);
            current.icon.revision = next_rev;
        }
        "default" => {
            let color = param_str(icon_input, &["color"]).unwrap_or("default");
            if !is_valid_icon_color(color) {
                return Err(format!("Unsupported workspace icon color: '{color}'"));
            }
            let glyph = param_str(icon_input, &["glyph"]).unwrap_or("default");
            if !WORKSPACE_ICON_GLYPHS.contains(&glyph) {
                return Err(format!("Unsupported workspace icon glyph: '{glyph}'"));
            }
            current.icon.revision = current.icon.revision.saturating_add(1);
            current.icon.mode = "default".to_string();
            current.icon.color = color.to_string();
            current.icon.glyph = Some(glyph.to_string());
            current.icon.asset_id = None;
            current.icon.dark_asset_id = None;
            current.image_data = None;
            current.dark_image_data = None;
            current.image_unavailable = false;
            current.dark_image_unavailable = Some(false);
        }
        "image" => {
            let color = param_str(icon_input, &["color"]).unwrap_or("default");
            if !is_valid_icon_color(color) {
                return Err(format!("Unsupported workspace icon color: '{color}'"));
            }
            let normalize_png = |raw: &str| -> Result<String, String> {
                let data_url = if raw.starts_with("data:image/png;base64,") {
                    raw.to_string()
                } else {
                    format!("data:image/png;base64,{raw}")
                };
                if data_url.len() > 720_000 {
                    return Err("Workspace icon PNG exceeds maximum size".to_string());
                }
                Ok(data_url)
            };

            let light_data = param_str(icon_input, &["dataBase64", "data_base64"])
                .map(normalize_png)
                .transpose()?;
            let dark_data = param_str(icon_input, &["darkDataBase64", "dark_data_base64"])
                .map(normalize_png)
                .transpose()?;

            current.icon.revision = current.icon.revision.saturating_add(1);
            current.icon.mode = "image".to_string();
            current.icon.color = color.to_string();
            current.icon.glyph = None;
            if let Some(img) = light_data {
                current.icon.asset_id = Some(format!("light-{}", Uuid::new_v4().simple()));
                current.image_data = Some(img);
                current.image_unavailable = false;
            }
            if let Some(dark_img) = dark_data {
                current.icon.dark_asset_id = Some(format!("dark-{}", Uuid::new_v4().simple()));
                current.dark_image_data = Some(dark_img);
                current.dark_image_unavailable = Some(false);
            }
        }
        other => return Err(format!("Unsupported workspace icon kind: '{other}'")),
    }

    save_workspace_icon(store, &current)?;
    events.emit(
        WORKSPACE_CATALOG_CHANGED_EVENT,
        serde_json::json!({ "workspaceId": workspace_id, "reason": "icon_updated" }),
    );
    serde_json::to_value(current).map_err(|e| format!("Failed to serialize icon snapshot: {e}"))
}

/// 通过“写同目录独立临时文件 -> 解绑旧路径/链接 -> rename 替换”安全覆盖单个人设文件，
/// 即使旧路径是指向 MEMORY.md 等文件的硬链接或软链接，也只会解绑该人设路径自身，绝不截断目标文件。
fn replace_persona_file_isolated(root: &Path, file_name: &str, content: &str) -> Result<(), String> {
    use std::io::Write;
    let target = root.join(file_name);
    let tmp_name = format!(
        ".flint-reset-{file_name}-{}-{}.tmp",
        std::process::id(),
        Uuid::new_v4().simple()
    );
    let tmp_path = root.join(tmp_name);
    {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("Failed to create temporary file for {file_name}: {e}"))?;
        file.write_all(content.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|e| {
                let _ = fs::remove_file(&tmp_path);
                format!("Failed to write temporary file for {file_name}: {e}")
            })?;
    }

    // 使用 symlink_metadata（不跟随软链接），确保软链接/悬空软链接/硬链接均先解除自身绑定
    match fs::symlink_metadata(&target) {
        Ok(meta) => {
            if meta.is_dir() && !meta.file_type().is_symlink() {
                let _ = fs::remove_file(&tmp_path);
                return Err(format!("Failed to reset {file_name}: target is a directory"));
            }
            if let Err(e) = fs::remove_file(&target) {
                let _ = fs::remove_file(&tmp_path);
                return Err(format!("Failed to unlink existing {file_name}: {e}"));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("Failed to inspect {file_name}: {e}"));
        }
    }

    fs::rename(&tmp_path, &target).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("Failed to replace {file_name}: {e}")
    })
}

/// 仅重置明确白名单内的人设模板文件（SOUL.md / IDENTITY.md / USER.md），
/// 严禁触碰或删除 MEMORY.md 等用户长期记忆或其它工作区文件。
fn reset_persona_files_sync(root: &Path) -> Result<(), String> {
    if !root.is_dir() {
        return Err(format!(
            "Workspace directory does not exist: '{}'",
            root.display()
        ));
    }
    let soul_default = "# SOUL\n\nYou are Flint, a helpful, concise, and reliable personal assistant.\n";
    let identity_default = "# IDENTITY\n\n- Name: Flint Assistant\n- Role: Personal Assistant\n";
    replace_persona_file_isolated(root, "SOUL.md", soul_default)?;
    replace_persona_file_isolated(root, "IDENTITY.md", identity_default)?;
    let user_path = root.join("USER.md");
    match fs::symlink_metadata(&user_path) {
        Ok(_) => {
            fs::remove_file(&user_path)
                .map_err(|e| format!("Failed to reset USER.md: {e}"))?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!("Failed to inspect USER.md: {e}"));
        }
    }
    Ok(())
}

fn scan_workspace_statistics_sync(root: &Path) -> Result<(Vec<String>, Value), String> {
    if !root.is_dir() {
        return Err(format!(
            "Workspace directory does not exist: '{}'",
            root.display()
        ));
    }
    let mut total_files = 0usize;
    let mut total_lines = 0usize;
    let mut total_size = 0u64;
    let mut files_by_language: BTreeMap<String, usize> = BTreeMap::new();
    let mut files_by_extension: BTreeMap<String, usize> = BTreeMap::new();

    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if total_files >= MAX_SCAN_FILES {
            break;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if total_files >= MAX_SCAN_FILES {
                break;
            }
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                if !SEARCH_SKIPPED_DIRS.contains(&name.as_str()) {
                    stack.push(path);
                }
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            total_files += 1;
            let len = entry.metadata().map(|m| m.len()).unwrap_or(0);
            total_size = total_size.saturating_add(len);

            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase)
                .unwrap_or_default();
            if !ext.is_empty() {
                *files_by_extension.entry(ext.clone()).or_insert(0) += 1;
                if let Some(lang) = language_for_extension(&ext) {
                    *files_by_language.entry(lang.to_string()).or_insert(0) += 1;
                }
            }
            if len <= MAX_LINE_COUNT_FILE_BYTES && !BINARY_EXTENSIONS.contains(&ext.as_str()) {
                if let Ok(content) = fs::read_to_string(&path) {
                    total_lines = total_lines.saturating_add(content.lines().count());
                }
            }
        }
    }

    let mut lang_pairs: Vec<(String, usize)> = files_by_language
        .iter()
        .map(|(k, v)| (k.clone(), *v))
        .collect();
    lang_pairs.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let languages: Vec<String> = lang_pairs.into_iter().map(|(lang, _)| lang).collect();

    let stats = serde_json::json!({
        "totalFiles": total_files,
        "totalLines": total_lines,
        "totalSize": total_size,
        "filesByLanguage": files_by_language,
        "filesByExtension": files_by_extension,
        "lastUpdated": now_iso_utc(),
    });
    Ok((languages, stats))
}

fn read_explorer_children_sync(dir_path: &Path) -> Result<Vec<ExplorerNodeDto>, String> {
    if !dir_path.exists() {
        return Err(format!("Directory does not exist: '{}'", dir_path.display()));
    }
    if !dir_path.is_dir() {
        return Err(format!("Path is not a directory: '{}'", dir_path.display()));
    }
    let entries = fs::read_dir(dir_path)
        .map_err(|e| format!("Failed to read directory '{}': {e}", dir_path.display()))?;
    let mut nodes = Vec::new();
    for entry in entries.flatten() {
        let entry_path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let meta = fs::metadata(&entry_path).ok();
        let is_directory = meta
            .as_ref()
            .map(fs::Metadata::is_dir)
            .unwrap_or_else(|| entry.file_type().map(|t| t.is_dir()).unwrap_or(false));
        let size = if is_directory {
            None
        } else {
            meta.as_ref().map(fs::Metadata::len)
        };
        let extension = if is_directory {
            None
        } else {
            entry_path
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_string)
        };
        let last_modified = meta
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs());
        nodes.push(ExplorerNodeDto {
            path: strip_windows_verbatim(entry_path),
            name,
            is_directory,
            size,
            extension,
            last_modified,
        });
    }
    nodes.sort_by(|a, b| {
        b.is_directory
            .cmp(&a.is_directory)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(nodes)
}

fn list_directory_files_sync(
    dir_path: &Path,
    extensions: Option<&[String]>,
) -> Result<Vec<String>, String> {
    if !dir_path.exists() {
        return Ok(Vec::new());
    }
    if !dir_path.is_dir() {
        return Err(format!("Path is not a directory: '{}'", dir_path.display()));
    }
    let mut files = Vec::new();
    let entries = fs::read_dir(dir_path)
        .map_err(|e| format!("Failed to read directory '{}': {e}", dir_path.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("Failed to read entry: {e}"))?;
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let matches_ext = match extensions {
            Some(exts) if !exts.is_empty() => path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|ext| {
                    exts.iter()
                        .any(|want| want.trim_start_matches('.').eq_ignore_ascii_case(ext))
                }),
            _ => true,
        };
        if matches_ext {
            files.push(name);
        }
    }
    files.sort();
    Ok(files)
}

fn reveal_in_explorer_sync(target: &Path) -> Result<(), String> {
    if !target.exists() {
        return Err(format!("Path does not exist: '{}'", target.display()));
    }
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("explorer");
        if target.is_dir() {
            cmd.arg(target);
        } else {
            cmd.arg(format!("/select,{}", target.display()));
        }
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Failed to launch Explorer: {e}"))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg("-R")
            .arg(target)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Failed to launch Finder: {e}"))?;
        Ok(())
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let dir = if target.is_dir() {
            target
        } else {
            target.parent().unwrap_or(target)
        };
        Command::new("xdg-open")
            .arg(dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Failed to launch file manager: {e}"))?;
        Ok(())
    }
}

fn compress_path_sync(source: &Path) -> Result<String, String> {
    if !source.exists() {
        return Err(format!("Path does not exist: '{}'", source.display()));
    }
    let parent = source
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "Cannot determine parent directory for compression".to_string())?;
    let file_name = source
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "Invalid file name for compression".to_string())?;

    let archive_path = generate_unique_sibling(&parent.join(format!("{file_name}.zip")));

    // Prefer `tar -a -c -f` (built-in on Windows 10/11 and modern BSD/GNU tar) or `zip`.
    let mut cmd = Command::new("tar");
    cmd.current_dir(parent)
        .args(["-a", "-c", "-f"])
        .arg(&archive_path)
        .arg(file_name)
        .stdin(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let output = cmd.output();
    if let Ok(out) = output {
        if out.status.success() && archive_path.exists() {
            return Ok(strip_windows_verbatim(archive_path));
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        let mut zip_cmd = Command::new("zip");
        zip_cmd
            .current_dir(parent)
            .arg("-r")
            .arg(&archive_path)
            .arg(file_name)
            .stdin(Stdio::null());
        if let Ok(out) = zip_cmd.output() {
            if out.status.success() && archive_path.exists() {
                return Ok(strip_windows_verbatim(archive_path));
            }
        }
    }

    Err(format!(
        "Failed to compress '{}': archive utility ('tar'/'zip') unavailable or failed",
        source.display()
    ))
}

fn decompress_path_sync(archive: &Path) -> Result<String, String> {
    if !archive.is_file() {
        return Err(format!("Archive file does not exist: '{}'", archive.display()));
    }
    let parent = archive
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "Cannot determine parent directory for archive".to_string())?;
    let name = archive
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "Invalid archive filename".to_string())?;
    let lower = name.to_ascii_lowercase();
    let folder_stem = if lower.ends_with(".tar.gz") {
        &name[..name.len() - 7]
    } else if lower.ends_with(".tgz") || lower.ends_with(".zip") || lower.ends_with(".tar") {
        &name[..name.len() - 4]
    } else {
        return Err(format!(
            "Unsupported archive format for '{}': expected .zip, .tar.gz, .tgz, or .tar",
            archive.display()
        ));
    };

    let dest_dir = generate_unique_sibling(&parent.join(folder_stem));
    fs::create_dir_all(&dest_dir)
        .map_err(|e| format!("Failed to create extraction directory: {e}"))?;

    let mut cmd = Command::new("tar");
    cmd.args(["-xf"])
        .arg(archive)
        .arg("-C")
        .arg(&dest_dir)
        .stdin(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    if let Ok(out) = cmd.output() {
        if out.status.success() {
            return Ok(strip_windows_verbatim(dest_dir));
        }
    }

    #[cfg(not(target_os = "windows"))]
    if lower.ends_with(".zip") {
        if let Ok(out) = Command::new("unzip")
            .args(["-o", "-q"])
            .arg(archive)
            .arg("-d")
            .arg(&dest_dir)
            .stdin(Stdio::null())
            .output()
        {
            if out.status.success() {
                return Ok(strip_windows_verbatim(dest_dir));
            }
        }
    }

    let _ = fs::remove_dir_all(&dest_dir);
    Err(format!(
        "Failed to decompress '{}': extraction utility failed",
        archive.display()
    ))
}

fn compile_latex_sync(tex_file: &Path, engine: &str) -> Result<Value, String> {
    if engine != "pdflatex" && engine != "xelatex" {
        return Err(format!(
            "Unsupported LaTeX engine '{engine}': expected 'pdflatex' or 'xelatex'"
        ));
    }
    if !tex_file.is_file() {
        return Err(format!(
            "LaTeX source file does not exist: '{}'",
            tex_file.display()
        ));
    }
    let probe = check_command(engine);
    if !probe.exists {
        return Err(format!(
            "LaTeX engine '{engine}' was not found on PATH; install TeX Live or MiKTeX"
        ));
    }
    let work_dir = tex_file
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let out_dir = std::env::temp_dir().join(format!("flint-latex-{}", Uuid::new_v4().simple()));
    fs::create_dir_all(&out_dir)
        .map_err(|e| format!("Failed to create LaTeX build directory: {e}"))?;

    let mut cmd = Command::new(probe.path.as_deref().unwrap_or(engine));
    cmd.current_dir(work_dir)
        .args(["-interaction=nonstopmode", "-halt-on-error"])
        .arg(format!("-output-directory={}", out_dir.display()))
        .arg(tex_file)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }

    let output = cmd.output().map_err(|e| {
        let _ = fs::remove_dir_all(&out_dir);
        format!("Failed to execute '{engine}': {e}")
    })?;
    let combined_log = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let stem = tex_file
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("document");
    let pdf_path = out_dir.join(format!("{stem}.pdf"));

    if !output.status.success() || !pdf_path.is_file() {
        let _ = fs::remove_dir_all(&out_dir);
        return Err(format!(
            "LaTeX compilation failed with exit code {:?}: {}",
            output.status.code(),
            combined_log.chars().take(1200).collect::<String>()
        ));
    }

    let pdf_bytes = fs::read(&pdf_path).map_err(|e| {
        let _ = fs::remove_dir_all(&out_dir);
        format!("Failed to read compiled PDF: {e}")
    })?;
    let _ = fs::remove_dir_all(&out_dir);

    Ok(serde_json::json!({
        "pdfBase64": base64_encode(&pdf_bytes),
        "log": combined_log,
    }))
}

fn decode_image_data_url(data_url: &str) -> Result<(Vec<u8>, Option<String>), String> {
    if !data_url.starts_with("data:") {
        return Err("Invalid image data URL".to_string());
    }
    let (header, payload) = data_url
        .split_once(',')
        .ok_or_else(|| "Invalid image data URL format".to_string())?;
    if !header.contains(";base64") {
        return Err("Only base64 image data URLs are supported".to_string());
    }
    let mime_type = header
        .strip_prefix("data:")
        .and_then(|v| v.split(';').next())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    let bytes = base64_decode(payload)?;
    Ok((bytes, mime_type))
}

fn image_ext_from_mime_or_name(mime: Option<&str>, name: &str) -> &'static str {
    match mime.unwrap_or_default().to_ascii_lowercase().as_str() {
        "image/jpeg" | "image/jpg" => "jpg",
        "image/png" => "png",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/bmp" => "bmp",
        _ => match Path::new(name)
            .extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("jpg" | "jpeg") => "jpg",
            Some("gif") => "gif",
            Some("webp") => "webp",
            Some("bmp") => "bmp",
            _ => "png",
        },
    }
}

// ─── Section 2 Implementations: Search Index, Streams & External Sources ─────

fn run_filename_search_stream_sync(
    root: &Path,
    pattern: &str,
    case_sensitive: bool,
    use_regex: bool,
    whole_word: bool,
    include_directories: bool,
    limit: usize,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(Vec<Value>, bool), String> {
    if !root.is_dir() {
        return Err(format!("Search root is not a directory: '{}'", root.display()));
    }
    let matcher = crate::filesystem::compile_search_matcher(pattern, case_sensitive, use_regex, whole_word)?;
    let mut groups = Vec::new();
    let mut truncated = false;
    let mut stack = vec![root.to_path_buf()];

    while let Some(dir) = stack.pop() {
        if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
            break;
        }
        if groups.len() >= limit {
            truncated = true;
            break;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
                break;
            }
            if groups.len() >= limit {
                truncated = true;
                break;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            let is_dir = ft.is_dir();
            if is_dir && SEARCH_SKIPPED_DIRS.contains(&name.as_str()) {
                continue;
            }
            if is_dir {
                stack.push(path.clone());
                if !include_directories {
                    continue;
                }
            }
            if matcher(if !use_regex && pattern.contains('/') {
                path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace('\\', "/")
            } else { name.clone() }.as_str()).is_some() {
                let display = strip_windows_verbatim(path);
                let item = serde_json::json!({
                    "path": display,
                    "name": name,
                    "isDirectory": is_dir,
                    "matchType": "fileName",
                });
                groups.push(serde_json::json!({
                    "path": display,
                    "name": name,
                    "isDirectory": is_dir,
                    "fileNameMatch": item,
                    "contentMatches": [],
                }));
            }
        }
    }

    Ok((groups, truncated))
}

fn run_content_search_stream_sync(
    root: &Path,
    pattern: &str,
    case_sensitive: bool,
    use_regex: bool,
    whole_word: bool,
    limit: usize,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(Vec<Value>, bool, usize), String> {
    if !root.is_dir() {
        return Err(format!("Search root is not a directory: '{}'", root.display()));
    }
    let matcher = crate::filesystem::compile_search_matcher(pattern, case_sensitive, use_regex, whole_word)?;
    let mut groups = Vec::new();
    let mut total_matches = 0usize;
    let mut candidate_docs = 0usize;
    let mut truncated = false;
    let mut stack = vec![root.to_path_buf()];

    while let Some(dir) = stack.pop() {
        if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
            break;
        }
        if total_matches >= limit {
            truncated = true;
            break;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
                break;
            }
            if total_matches >= limit {
                truncated = true;
                break;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            if ft.is_dir() {
                if !SEARCH_SKIPPED_DIRS.contains(&name.as_str()) {
                    stack.push(path);
                }
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase)
                .unwrap_or_default();
            if BINARY_EXTENSIONS.contains(&ext.as_str()) {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.len() > MAX_CONTENT_SEARCH_FILE_BYTES {
                continue;
            }
            let Ok(content) = fs::read_to_string(&path) else {
                continue;
            };
            candidate_docs += 1;

            let display = strip_windows_verbatim(path);
            let mut file_matches = Vec::new();
            for (idx, line) in content.lines().enumerate() {
                if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
                    break;
                }
                if total_matches >= limit {
                    truncated = true;
                    break;
                }
                if let Some((start, end)) = matcher(line)
                {
                    let preview_before = line[..start]
                        .chars()
                        .rev()
                        .take(26)
                        .collect::<String>()
                        .chars()
                        .rev()
                        .collect::<String>();
                    let preview_inside = line[start..end].to_string();
                    let preview_after: String = line[end..].chars().take(120).collect();
                    let matched_content: String = line.chars().take(250).collect();
                    file_matches.push(serde_json::json!({
                        "path": display,
                        "name": name,
                        "isDirectory": false,
                        "matchType": "content",
                        "lineNumber": idx + 1,
                        "matchedContent": matched_content,
                        "previewBefore": preview_before,
                        "previewInside": preview_inside,
                        "previewAfter": preview_after,
                    }));
                    total_matches += 1;
                }
            }
            if !file_matches.is_empty() {
                groups.push(serde_json::json!({
                    "path": display,
                    "name": name,
                    "isDirectory": false,
                    "contentMatches": file_matches,
                }));
            }
        }
    }

    Ok((groups, truncated, candidate_docs))
}

/// External-source discovery and removed-session import were retired from the
/// bundled host. This is capability negotiation, not a zero-result scan.
fn external_source_availability() -> Value {
    serde_json::json!({
        "schemaVersion": 1,
        "status": "unsupported",
        "code": "host_capability_unavailable",
        "detail": "This host does not include the external source service",
        "retryable": false,
        "supportedCommands": [],
        "hostCapabilities": {
            "canRefresh": false,
            "canMutatePolicy": false,
            "canManageSources": false,
            "canApproveRuntime": false,
            "canExecuteExternalAssets": false,
            "canSetSafeMode": false,
            "canRevealSourceLocation": false
        }
    })
}

// ─── Section 3 Implementations: File Watch & ACP Full Lifecycle ───────────────

fn should_ignore_watch_path(relative_path: &Path) -> bool {
    for component in relative_path.components() {
        if let Component::Normal(os_str) = component {
            if let Some(name) = os_str.to_str() {
                if FILE_WATCH_EXCLUDED_DIRS.contains(&name) {
                    return true;
                }
            }
        }
    }
    if let Some(name) = relative_path.file_name().and_then(|n| n.to_str()) {
        if name.ends_with('~')
            || name.ends_with(".swp")
            || name.ends_with(".swo")
            || name.ends_with(".swn")
            || name.starts_with(".#")
            || name.ends_with(".tmp")
            || name.ends_with(".temp")
            || name.ends_with(".bak")
            || name.ends_with(".old")
            || (name.starts_with('#') && name.ends_with('#'))
            || name == ".DS_Store"
            || name == "Thumbs.db"
            || name == "desktop.ini"
            || name.ends_with(".crdownload")
            || name.ends_with(".part")
        {
            return true;
        }
    }
    false
}

fn convert_notify_event_kind(kind: &NotifyEventKind) -> Option<&'static str> {
    match kind {
        NotifyEventKind::Create(_) => Some("create"),
        NotifyEventKind::Modify(ModifyKind::Name(RenameMode::Both)) => Some("rename"),
        NotifyEventKind::Modify(ModifyKind::Name(RenameMode::From)) => Some("remove"),
        NotifyEventKind::Modify(ModifyKind::Name(RenameMode::To)) => Some("create"),
        NotifyEventKind::Modify(_) => Some("modify"),
        NotifyEventKind::Remove(_) => Some("remove"),
        NotifyEventKind::Other => Some("other"),
        _ => None,
    }
}

fn strip_verbatim_prefix_str(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        return rest.to_string();
    }
    raw.to_string()
}

fn strip_prefix_for_watch(
    event_path: &Path,
    root: &Path,
    case_insensitive: bool,
) -> Option<PathBuf> {
    if let Ok(rel) = event_path.strip_prefix(root) {
        return Some(rel.to_path_buf());
    }
    if !case_insensitive {
        return None;
    }

    let event_norm = strip_verbatim_prefix_str(&event_path.to_string_lossy());
    let root_norm = strip_verbatim_prefix_str(&root.to_string_lossy());
    let mut event_comps = Path::new(&event_norm).components();
    for root_comp in Path::new(&root_norm).components() {
        let ev_comp = event_comps.next()?;
        if ev_comp != root_comp {
            let ev_s = ev_comp.as_os_str().to_string_lossy();
            let root_s = root_comp.as_os_str().to_string_lossy();
            if !ev_s.eq_ignore_ascii_case(&root_s) {
                return None;
            }
        }
    }
    Some(event_comps.as_path().to_path_buf())
}

fn project_watched_event_path_with_case(
    event_path: &Path,
    watches: &HashMap<String, FileWatchEntry>,
    case_insensitive: bool,
) -> Option<(String, PathBuf)> {
    let mut best: Option<(usize, &FileWatchEntry, PathBuf)> = None;
    for entry in watches.values() {
        let reg_root = Path::new(&entry.path);
        let rel = strip_prefix_for_watch(event_path, reg_root, case_insensitive)
            .or_else(|| strip_prefix_for_watch(event_path, &entry.backend_root, case_insensitive));
        if let Some(rel_path) = rel {
            let depth = reg_root.components().count();
            if best.as_ref().is_none_or(|(d, _, _)| depth > *d) {
                best = Some((depth, entry, rel_path));
            }
        }
    }
    let (_, entry, rel_path) = best?;
    if should_ignore_watch_path(&rel_path) {
        return None;
    }
    let projected = if rel_path.as_os_str().is_empty() {
        PathBuf::from(&entry.path)
    } else {
        Path::new(&entry.path).join(&rel_path)
    };
    Some((strip_windows_verbatim(projected), rel_path))
}

fn project_watched_event_path(
    event_path: &Path,
    watches: &HashMap<String, FileWatchEntry>,
) -> Option<(String, PathBuf)> {
    project_watched_event_path_with_case(event_path, watches, cfg!(windows))
}

fn convert_notify_event_to_payloads(
    event: &NotifyEvent,
    watches: &HashMap<String, FileWatchEntry>,
    ts: u64,
) -> Vec<(String, &'static str, Value)> {
    let mut out = Vec::new();
    if matches!(event.kind, NotifyEventKind::Modify(ModifyKind::Name(_))) && event.paths.len() >= 2
    {
        let from_proj = project_watched_event_path(&event.paths[0], watches);
        let to_proj = project_watched_event_path(&event.paths[1], watches);
        match (from_proj, to_proj) {
            (Some((from_path, _)), Some((to_path, _))) => {
                let key = format!("{from_path}->{to_path}");
                out.push((
                    key,
                    "rename",
                    serde_json::json!({
                        "path": to_path,
                        "from": from_path,
                        "to": to_path,
                        "kind": "rename",
                        "timestamp": ts,
                    }),
                ));
            }
            (Some((from_path, _)), None) => {
                out.push((
                    from_path.clone(),
                    "remove",
                    serde_json::json!({
                        "path": from_path,
                        "kind": "remove",
                        "timestamp": ts,
                    }),
                ));
            }
            (None, Some((to_path, _))) => {
                out.push((
                    to_path.clone(),
                    "create",
                    serde_json::json!({
                        "path": to_path,
                        "kind": "create",
                        "timestamp": ts,
                    }),
                ));
            }
            (None, None) => {}
        }
        return out;
    }

    let Some(raw_kind) = convert_notify_event_kind(&event.kind) else {
        return out;
    };
    let kind_str = if raw_kind == "rename" {
        "modify"
    } else {
        raw_kind
    };
    for p in &event.paths {
        if let Some((display_path, _)) = project_watched_event_path(p, watches) {
            out.push((
                display_path.clone(),
                kind_str,
                serde_json::json!({
                    "path": display_path,
                    "kind": kind_str,
                    "timestamp": ts,
                }),
            ));
        }
    }
    out
}

async fn ensure_file_watcher_running(
    store: &Arc<InfraExtStore>,
    events: &DaemonEventBus,
) -> Result<(), String> {
    let mut guard = store.file_watch.lock().await;

    if guard.watches.is_empty() {
        guard.shutdown_watcher();
        guard.healthy = true;
        guard.failure = None;
        return Ok(());
    }

    if guard.watcher.is_some() && guard.debounce_task.is_some() {
        return Ok(());
    }

    guard.shutdown_watcher();
    let gen = guard.generation;
    let (tx, mut rx) = mpsc::unbounded_channel::<notify::Result<NotifyEvent>>();
    let tx_cb = tx.clone();

    let mut watcher = match RecommendedWatcher::new(
        move |res| {
            let _ = tx_cb.send(res);
        },
        NotifyConfig::default(),
    ) {
        Ok(w) => w,
        Err(err) => {
            let detail = err.to_string();
            guard.healthy = false;
            guard.failure = Some(serde_json::json!({
                "code": "backend_unavailable",
                "detail": detail,
            }));
            return Err(format!("Failed to create filesystem watcher: {detail}"));
        }
    };

    let targets: Vec<(String, bool)> = guard
        .watches
        .values()
        .map(|entry| (entry.path.clone(), entry.recursive))
        .collect();
    for (path_str, recursive) in targets {
        let mode = if recursive {
            RecursiveMode::Recursive
        } else {
            RecursiveMode::NonRecursive
        };
        if let Err(err) = watcher.watch(Path::new(&path_str), mode) {
            let detail = err.to_string();
            guard.healthy = false;
            guard.failure = Some(serde_json::json!({
                "code": "backend_unavailable",
                "detail": detail,
                "path": path_str,
            }));
            return Err(format!("Failed to watch path '{path_str}': {detail}"));
        }
    }

    let store_bg = Arc::clone(store);
    let events_bg = events.clone();
    let handle = tokio::spawn(async move {
        let debounce = Duration::from_millis(FILE_WATCH_DEBOUNCE_MS);
        let mut pending: Vec<Value> = Vec::new();
        let mut seen_batch: HashSet<(String, &'static str)> = HashSet::new();
        let timer = tokio::time::sleep(debounce);
        tokio::pin!(timer);
        let mut timer_armed = false;

        loop {
            tokio::select! {
                maybe_res = rx.recv() => {
                    let Some(res) = maybe_res else {
                        break;
                    };
                    let watch_guard = store_bg.file_watch.lock().await;
                    if watch_guard.generation != gen {
                        break;
                    }
                    match res {
                        Ok(event) => {
                            let ts = now_unix_secs();
                            let payloads =
                                convert_notify_event_to_payloads(&event, &watch_guard.watches, ts);
                            for (dedup_key, kind_str, payload) in payloads {
                                if seen_batch.insert((dedup_key, kind_str)) {
                                    pending.push(payload);
                                }
                            }
                            if !pending.is_empty() && !timer_armed {
                                timer.as_mut().reset(tokio::time::Instant::now() + debounce);
                                timer_armed = true;
                            }
                        }
                        Err(err) => {
                            drop(watch_guard);
                            let mut wg = store_bg.file_watch.lock().await;
                            if wg.generation != gen {
                                break;
                            }
                            wg.healthy = false;
                            wg.failure = Some(serde_json::json!({
                                "code": "backend_unavailable",
                                "detail": err.to_string(),
                            }));
                            let status = wg.status_value();
                            drop(wg);
                            events_bg.emit(FILE_WATCH_STATUS_CHANGED_EVENT, status);
                        }
                    }
                }
                () = &mut timer, if timer_armed => {
                    timer_armed = false;
                    if !pending.is_empty() {
                        let batch = std::mem::take(&mut pending);
                        seen_batch.clear();
                        let guard = store_bg.file_watch.lock().await;
                        if guard.generation != gen {
                            break;
                        }
                        drop(guard);
                        events_bg.emit(FILE_SYSTEM_CHANGED_EVENT, Value::Array(batch));
                    }
                }
            }
        }
    });

    guard.watcher = Some(watcher);
    guard.event_tx = Some(tx);
    guard.debounce_task = Some(handle);
    guard.healthy = true;
    guard.failure = None;
    Ok(())
}

fn default_acp_json_config() -> Value {
    let mut clients = Map::new();
    for preset in BUILTIN_ACP_PRESETS {
        clients.insert(
            preset.id.to_string(),
            serde_json::json!({
                "name": preset.display_name,
                "command": preset.command,
                "args": preset.args,
                "enabled": true,
                "readonly": false,
                "permissionMode": "ask",
                "subagent": {
                    "enabled": true,
                }
            }),
        );
    }
    serde_json::json!({ "acpClients": clients })
}

fn extract_acp_clients_map(value: &Value) -> Option<&Map<String, Value>> {
    let obj = value.as_object()?;
    obj.get("acpClients")
        .or_else(|| obj.get("acp_clients"))
        .and_then(Value::as_object)
}

fn normalize_acp_config_value(value: Value) -> Option<Value> {
    let obj = value.as_object()?;
    if obj.get("acpClients").and_then(Value::as_object).is_some() {
        return Some(value);
    }
    if let Some(clients) = obj.get("acp_clients").and_then(Value::as_object) {
        let mut normalized = obj.clone();
        normalized.insert("acpClients".to_string(), Value::Object(clients.clone()));
        return Some(Value::Object(normalized));
    }
    None
}

fn read_acp_config_from_app_json(app_config_path: &Path) -> Option<Value> {
    let raw = fs::read_to_string(app_config_path).ok()?;
    let root: Value = serde_json::from_str(&raw).ok()?;
    let acp_section = root.get("acp_clients").cloned()?;
    normalize_acp_config_value(acp_section)
}

fn read_acp_config_json(base_dir: &Path) -> Option<Value> {
    let primary = base_dir.join("acp_config.json");
    let fallback = base_dir.join("acp.json");
    let path = if primary.is_file() {
        primary
    } else if fallback.is_file() {
        fallback
    } else {
        return None;
    };
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(normalize_acp_config_value)
}

fn read_acp_config_json_with_app_config(
    base_dir: &Path,
    app_config_path: Option<&Path>,
) -> Option<Value> {
    if let Some(cfg_path) = app_config_path {
        if let Some(val) = read_acp_config_from_app_json(cfg_path) {
            return Some(val);
        }
    }
    let default_app_json = base_dir.join("config").join("app.json");
    if app_config_path != Some(default_app_json.as_path()) {
        if let Some(val) = read_acp_config_from_app_json(&default_app_json) {
            return Some(val);
        }
    }
    read_acp_config_json(base_dir)
}

async fn load_acp_config_value(store: &InfraExtStore) -> Option<Value> {
    if let Ok(val) = store.config_store.get_path(Some("acp_clients")).await {
        if let Some(normalized) = normalize_acp_config_value(val) {
            return Some(normalized);
        }
    }
    let base_dir = store.base_dir.clone();
    let app_config_path = store.config_store.path().to_path_buf();
    tokio::task::spawn_blocking(move || {
        read_acp_config_json_with_app_config(&base_dir, Some(&app_config_path))
    })
    .await
    .ok()
    .flatten()
}

fn load_acp_config_text(path: &Path, app_config_path: Option<&Path>) -> Result<String, String> {
    if let Some(cfg_path) = app_config_path {
        if let Some(val) = read_acp_config_from_app_json(cfg_path) {
            return serde_json::to_string_pretty(&val)
                .map_err(|e| format!("Failed to serialize ACP config from app.json: {e}"));
        }
    }
    if path.is_file() {
        return fs::read_to_string(path)
            .map_err(|e| format!("Failed to read ACP config '{}': {e}", path.display()));
    }
    if let Some(parent) = path.parent() {
        let fallback = parent.join("acp.json");
        if fallback.is_file() {
            return fs::read_to_string(&fallback)
                .map_err(|e| format!("Failed to read ACP config '{}': {e}", fallback.display()));
        }
    }
    let default_val = default_acp_json_config();
    serde_json::to_string_pretty(&default_val)
        .map_err(|e| format!("Failed to serialize default ACP config: {e}"))
}

fn parse_acp_config_text(raw: &str) -> Result<Value, String> {
    let parsed: Value = serde_json::from_str(raw)
        .map_err(|e| format!("Invalid ACP JSON configuration: {e}"))?;
    if !parsed.is_object() {
        return Err("ACP JSON configuration root must be an object".to_string());
    }
    Ok(parsed)
}

fn which_executable(cmd: &str, custom_path: Option<&str>) -> Option<PathBuf> {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(path_val) = custom_path.filter(|s| !s.trim().is_empty()) {
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        if let Ok(found) = which::which_in(trimmed, Some(path_val), &cwd) {
            return Some(found);
        }
    }
    if let Ok(found) = which::which(trimmed) {
        return Some(found);
    }
    let fallback = check_command(trimmed);
    fallback.path.map(PathBuf::from)
}

fn find_local_adapter_bin(base_dir: &Path, client_id: &str, adapter_bin: &str) -> Option<PathBuf> {
    let bin_dir = base_dir
        .join("acp_adapters")
        .join(sanitize_id(client_id))
        .join("node_modules")
        .join(".bin");
    #[cfg(windows)]
    {
        for ext in [".cmd", ".exe", ".bat", ""] {
            let cand = bin_dir.join(format!("{adapter_bin}{ext}"));
            if cand.is_file() {
                return Some(cand);
            }
        }
        None
    }
    #[cfg(not(windows))]
    {
        let cand = bin_dir.join(adapter_bin);
        if cand.is_file() {
            Some(cand)
        } else {
            None
        }
    }
}

struct AcpProbeTarget {
    id: String,
    tool_cmd: String,
    adapter_spec: Option<(&'static str, Option<&'static str>)>,
    custom_path: Option<String>,
    enabled: bool,
}

fn probe_acp_requirements_sync(
    config_path: &Path,
    app_config_path: Option<&Path>,
    preloaded_cfg: Option<Value>,
) -> Vec<Value> {
    let base_dir = config_path.parent().unwrap_or_else(|| Path::new("."));
    let parsed_cfg = preloaded_cfg
        .and_then(normalize_acp_config_value)
        .or_else(|| app_config_path.and_then(read_acp_config_from_app_json))
        .or_else(|| {
            fs::read_to_string(config_path)
                .ok()
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                .and_then(normalize_acp_config_value)
        })
        .or_else(|| read_acp_config_json_with_app_config(base_dir, app_config_path));
    let configured_clients = parsed_cfg.as_ref().and_then(extract_acp_clients_map);

    let mut targets: Vec<AcpProbeTarget> = BUILTIN_ACP_PRESETS
        .iter()
        .map(|preset| {
            let cfg = configured_clients.and_then(|map| map.get(preset.id));
            let enabled = cfg
                .and_then(|c| c.get("enabled"))
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let custom_path = cfg
                .and_then(|c| c.get("env"))
                .and_then(Value::as_object)
                .and_then(|env| {
                    env.iter()
                        .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
                        .and_then(|(_, v)| v.as_str())
                })
                .map(str::to_string);
            let tool_cmd = if preset.adapter_package.is_none() {
                cfg.and_then(|c| c.get("command"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(preset.tool_command)
                    .to_string()
            } else {
                preset.tool_command.to_string()
            };
            AcpProbeTarget {
                id: preset.id.to_string(),
                tool_cmd,
                adapter_spec: preset.adapter_package.map(|pkg| (pkg, preset.adapter_bin)),
                custom_path,
                enabled,
            }
        })
        .collect();

    let mut seen: HashSet<String> = targets.iter().map(|t| t.id.clone()).collect();
    if let Some(clients) = configured_clients {
        for (client_id, cfg) in clients {
            if !seen.insert(client_id.clone()) {
                continue;
            }
            let enabled = cfg
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let custom_path = cfg
                .get("env")
                .and_then(Value::as_object)
                .and_then(|env| {
                    env.iter()
                        .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
                        .and_then(|(_, v)| v.as_str())
                })
                .map(str::to_string);
            let cmd = cfg
                .get("command")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(client_id.as_str())
                .to_string();
            targets.push(AcpProbeTarget {
                id: client_id.clone(),
                tool_cmd: cmd,
                adapter_spec: None,
                custom_path,
                enabled,
            });
        }
    }

    let mut probes = Vec::with_capacity(targets.len());
    for AcpProbeTarget {
        id,
        tool_cmd,
        adapter_spec,
        custom_path,
        enabled,
    } in targets
    {
        let tool_resolved = which_executable(&tool_cmd, custom_path.as_deref());
        let tool_installed = tool_resolved.is_some();
        let mut notes = Vec::new();
        if !enabled {
            notes.push("Client is disabled in acp_config.json".to_string());
        }
        if !tool_installed {
            notes.push(format!("CLI '{tool_cmd}' was not found on PATH"));
        }
        let tool_json = serde_json::json!({
            "name": tool_cmd,
            "installed": tool_installed,
            "path": tool_resolved.map(strip_windows_verbatim),
        });

        let (adapter_json, adapter_ok) = if let Some((adapter_pkg, adapter_bin)) = adapter_spec {
            let local_bin = adapter_bin.and_then(|bin| find_local_adapter_bin(base_dir, &id, bin));
            let global_bin = adapter_bin.and_then(|bin| which_executable(bin, custom_path.as_deref()));
            let npx_path = which_executable("npx", custom_path.as_deref());
            let (installed, resolved_path) = if let Some(p) = local_bin {
                (true, Some(strip_windows_verbatim(p)))
            } else if let Some(p) = global_bin {
                (true, Some(strip_windows_verbatim(p)))
            } else if let Some(p) = npx_path {
                (true, Some(format!("npx ({})", strip_windows_verbatim(p))))
            } else {
                notes.push(format!(
                    "Adapter '{adapter_pkg}' requires 'npx' or predownloaded adapter on PATH"
                ));
                (false, None)
            };
            (
                Some(serde_json::json!({
                    "name": adapter_pkg,
                    "installed": installed,
                    "path": resolved_path,
                })),
                installed,
            )
        } else {
            (None, true)
        };

        let mut item = serde_json::json!({
            "id": id,
            "tool": tool_json,
            "runnable": enabled && tool_installed && adapter_ok,
            "notes": notes,
        });
        if let Some(adapter_val) = adapter_json {
            item["adapter"] = adapter_val;
        }
        if id == "agy" || id == "antigravity" {
            item["antigravityCapabilities"] = serde_json::json!({
                "promptSteering": true,
                "fullModelList": true,
            });
        }
        probes.push(item);
    }

    probes
}

struct AcpLaunchSpec {
    program: PathBuf,
    args: Vec<String>,
    env: HashMap<String, String>,
    permission_mode: String,
    default_model: Option<String>,
}

fn resolve_acp_launch_spec(
    base_dir: &Path,
    client_id: &str,
    preloaded_cfg: Option<&Value>,
    app_config_path: Option<&Path>,
) -> Result<AcpLaunchSpec, String> {
    let owned_cfg;
    let config_json = if let Some(val) = preloaded_cfg {
        Some(val)
    } else {
        owned_cfg = read_acp_config_json_with_app_config(base_dir, app_config_path);
        owned_cfg.as_ref()
    };
    let clients_obj = config_json.and_then(extract_acp_clients_map);
    let cfg = clients_obj.and_then(|map| {
        map.get(client_id).or_else(|| match client_id {
            "antigravity" => map.get("agy"),
            "agy" => map.get("antigravity"),
            "freehand" => map.get("flint-freehand"),
            "flint-freehand" => map.get("freehand"),
            _ => None,
        })
    });
    let preset = find_builtin_acp_preset(client_id);

    if cfg.is_none() && preset.is_none() {
        return Err(format!(
            "ACP client '{client_id}' is unknown and not configured in acp_config.json"
        ));
    }

    if let Some(cfg_val) = cfg {
        if cfg_val.get("enabled").and_then(Value::as_bool) == Some(false) {
            return Err(format!("ACP client '{client_id}' is disabled"));
        }
    }

    let mut env = HashMap::new();
    if let Some(env_obj) = cfg.and_then(|c| c.get("env")).and_then(Value::as_object) {
        for (k, v) in env_obj {
            if let Some(s) = v.as_str() {
                env.insert(k.clone(), s.to_string());
            }
        }
    }

    let permission_mode = cfg
        .and_then(|c| c.get("permissionMode").or_else(|| c.get("permission_mode")))
        .and_then(Value::as_str)
        .unwrap_or("ask")
        .to_string();
    let default_model = cfg
        .and_then(|c| c.get("defaultModel").or_else(|| c.get("default_model")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let cfg_command = cfg
        .and_then(|c| c.get("command"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let cfg_args: Option<Vec<String>> = cfg
        .and_then(|c| c.get("args"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        });

    let raw_command = cfg_command
        .or_else(|| preset.map(|p| p.command))
        .unwrap_or(client_id)
        .to_string();
    let mut args = match cfg_args {
        Some(list) if !list.is_empty() => list,
        _ => match preset {
            Some(p) if raw_command == p.command => p.args.iter().map(|s| (*s).to_string()).collect(),
            _ => Vec::new(),
        },
    };

    let custom_path = env
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
        .map(|(_, v)| v.as_str());

    // If configured command is `npx` and an adapter was predownloaded locally
    // while `npx` is absent, use the local adapter binary directly.
    let mut final_program = which_executable(&raw_command, custom_path);
    if final_program.is_none() && raw_command == "npx" {
        if let Some(adapter_bin) = preset.and_then(|p| p.adapter_bin) {
            if let Some(local_bin) = find_local_adapter_bin(base_dir, client_id, adapter_bin) {
                final_program = Some(local_bin);
                args.clear();
            }
        }
    }

    let program = final_program.ok_or_else(|| {
        format!(
            "ACP client '{client_id}' executable '{raw_command}' was not found on PATH; install it or configure its path in acp_config.json"
        )
    })?;

    Ok(AcpLaunchSpec {
        program,
        args,
        env,
        permission_mode,
        default_model,
    })
}

async fn run_package_install_command(
    program: &Path,
    args: &[&str],
    timeout_secs: u64,
    context_label: &str,
) -> Result<(), String> {
    let mut cmd = TokioCommand::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }

    let output = tokio::time::timeout(Duration::from_secs(timeout_secs), cmd.output())
        .await
        .map_err(|_| format!("{context_label} timed out after {timeout_secs}s"))?
        .map_err(|e| format!("Failed to spawn {context_label}: {e}"))?;

    if output.status.success() {
        return Ok(());
    }

    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let detail = if !stderr.is_empty() {
        stderr
    } else if !stdout.is_empty() {
        stdout
    } else {
        format!("exit code {:?}", output.status.code())
    };
    Err(format!("{context_label} failed: {detail}"))
}

fn default_acp_commands_for_client(client_id: &str) -> Vec<Value> {
    vec![
        serde_json::json!({
            "name": "help",
            "description": format!("Show available commands for {client_id}"),
        }),
        serde_json::json!({
            "name": "clear",
            "description": "Clear conversation context",
        }),
        serde_json::json!({
            "name": "compact",
            "description": "Compact conversation history",
        }),
    ]
}

fn default_acp_models_for_client(client_id: &str) -> Vec<Value> {
    match client_id {
        "claude-code" => vec![
            serde_json::json!({
                "id": "claude-sonnet-4-5",
                "name": "Claude Sonnet 4.5",
                "providerName": "Anthropic",
                "contextWindow": 200000,
            }),
            serde_json::json!({
                "id": "claude-opus-4-1",
                "name": "Claude Opus 4.1",
                "providerName": "Anthropic",
                "contextWindow": 200000,
            }),
        ],
        "codex" => vec![serde_json::json!({
            "id": "gpt-5-codex",
            "name": "GPT-5 Codex",
            "providerName": "OpenAI",
            "contextWindow": 200000,
        })],
        "gemini" => vec![serde_json::json!({
            "id": "gemini-2.5-pro",
            "name": "Gemini 2.5 Pro",
            "providerName": "Google",
            "contextWindow": 1000000,
        })],
        _ => vec![serde_json::json!({
            "id": "default",
            "name": "Default Model",
            "providerName": client_id,
        })],
    }
}

fn provider_prefix_from_model_id(id: &str, description: Option<&str>) -> Option<String> {
    let extract = |s: &str| -> Option<String> {
        let (provider, model) = s.trim().split_once('/')?;
        let p = provider.trim();
        let m = model.trim();
        if !p.is_empty() && !m.is_empty() {
            Some(p.to_string())
        } else {
            None
        }
    };
    description.and_then(extract).or_else(|| extract(id))
}

fn acp_client_id_aliases(client_id: &str) -> Vec<&str> {
    match client_id {
        "antigravity" => vec!["antigravity", "agy"],
        "agy" => vec!["agy", "antigravity"],
        "freehand" => vec!["freehand", "flint-freehand"],
        "flint-freehand" => vec!["flint-freehand", "freehand"],
        other => vec![other],
    }
}

fn normalize_acp_tool_name_part(value: &str) -> String {
    let sanitized: String = value
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    sanitized.trim_matches('_').to_string()
}

fn acp_external_agent_tool_name(client_id: &str) -> String {
    format!("acp__{}__prompt", normalize_acp_tool_name_part(client_id))
}

fn normalize_acp_permission_mode(raw: Option<&str>) -> &'static str {
    match raw.map(str::trim) {
        Some("allow_once" | "allowOnce") => "allow_once",
        Some("reject_once" | "rejectOnce") => "reject_once",
        _ => "ask",
    }
}

fn normalize_acp_client_status(raw: Option<&str>) -> &'static str {
    match raw.map(str::trim) {
        Some("starting") => "starting",
        Some("running") => "running",
        Some("stopped") => "stopped",
        Some("failed") => "failed",
        _ => "configured",
    }
}

fn build_acp_client_info_json(
    id: &str,
    preset: Option<&BuiltinAcpPreset>,
    cfg: Option<&Value>,
    alive_clients: &HashSet<String>,
    runtime_statuses: &HashMap<String, String>,
    session_counts: &HashMap<String, usize>,
) -> Value {
    let name = cfg
        .and_then(|c| c.get("name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| preset.map(|p| p.display_name.to_string()))
        .unwrap_or_else(|| id.to_string());

    let cfg_command = cfg
        .and_then(|c| c.get("command"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let command = cfg_command
        .or_else(|| preset.map(|p| p.command))
        .unwrap_or(id)
        .to_string();

    let args: Vec<String> = match cfg.and_then(|c| c.get("args")).and_then(Value::as_array) {
        Some(arr) => arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect(),
        None => match preset {
            Some(p) if cfg_command.is_none() || cfg_command == Some(p.command) => {
                p.args.iter().map(|s| (*s).to_string()).collect()
            }
            _ => Vec::new(),
        },
    };

    let enabled = cfg
        .and_then(|c| c.get("enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let readonly = cfg
        .and_then(|c| c.get("readonly"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let permission_mode = normalize_acp_permission_mode(
        cfg.and_then(|c| c.get("permissionMode").or_else(|| c.get("permission_mode")))
            .and_then(Value::as_str),
    );

    let subagent_cfg = cfg.and_then(|c| c.get("subagent")).and_then(Value::as_object);
    let subagent_enabled = subagent_cfg
        .and_then(|s| s.get("enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let mut subagent_obj = Map::new();
    subagent_obj.insert("enabled".to_string(), Value::Bool(subagent_enabled));
    if let Some(desc) = subagent_cfg
        .and_then(|s| s.get("description"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        subagent_obj.insert("description".to_string(), Value::String(desc.to_string()));
    }
    if let Some(best_for) = subagent_cfg
        .and_then(|s| s.get("bestFor").or_else(|| s.get("best_for")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        subagent_obj.insert("bestFor".to_string(), Value::String(best_for.to_string()));
    }

    let status = if alive_clients.contains(id) {
        "running"
    } else {
        normalize_acp_client_status(runtime_statuses.get(id).map(String::as_str))
    };
    let session_count = session_counts.get(id).copied().unwrap_or(0);

    serde_json::json!({
        "id": id,
        "name": name,
        "command": command,
        "args": args,
        "enabled": enabled,
        "readonly": readonly,
        "subagent": Value::Object(subagent_obj),
        "permissionMode": permission_mode,
        "status": status,
        "toolName": acp_external_agent_tool_name(id),
        "sessionCount": session_count,
    })
}

async fn list_acp_clients_info(store: &InfraExtStore) -> Vec<Value> {
    let parsed_cfg = load_acp_config_value(store).await;
    let configured_clients = parsed_cfg.as_ref().and_then(extract_acp_clients_map);

    let runtime_statuses = {
        let rt = store.acp_runtime.lock().await;
        rt.client_statuses.clone()
    };
    let alive_clients: HashSet<String> = store
        .acp_live
        .live_clients
        .iter()
        .filter(|entry| entry.value().is_alive())
        .map(|entry| entry.key().clone())
        .collect();
    let mut session_counts: HashMap<String, usize> = HashMap::new();
    for entry in store.acp_live.session_meta.iter() {
        let meta = entry.value();
        if !meta.agent_disconnected {
            *session_counts.entry(meta.client_id.clone()).or_insert(0) += 1;
        }
    }

    let mut clients_map: BTreeMap<String, Value> = BTreeMap::new();
    for preset in BUILTIN_ACP_PRESETS {
        let cfg = configured_clients.and_then(|map| map.get(preset.id));
        let info = build_acp_client_info_json(
            preset.id,
            Some(preset),
            cfg,
            &alive_clients,
            &runtime_statuses,
            &session_counts,
        );
        clients_map.insert(preset.id.to_string(), info);
    }

    if let Some(configured) = configured_clients {
        for (client_id, cfg) in configured {
            if clients_map.contains_key(client_id) {
                continue;
            }
            let alias_preset = find_builtin_acp_preset(client_id);
            let info = build_acp_client_info_json(
                client_id,
                alias_preset,
                Some(cfg),
                &alive_clients,
                &runtime_statuses,
                &session_counts,
            );
            clients_map.insert(client_id.clone(), info);
        }
    }

    clients_map.into_values().collect()
}

fn extract_models_from_cache_entry(entry: &Value) -> Option<&Vec<Value>> {
    if let Some(arr) = entry.as_array() {
        return Some(arr);
    }
    let obj = entry.as_object()?;
    obj.get("models")
        .or_else(|| obj.get("availableModels"))
        .or_else(|| obj.get("available_models"))
        .and_then(Value::as_array)
}

fn read_cached_acp_client_models(cache_path: &Path, client_id: &str) -> Vec<Value> {
    let Ok(raw) = fs::read_to_string(cache_path) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(root) = parsed.as_object() else {
        return Vec::new();
    };

    let aliases = acp_client_id_aliases(client_id);
    let containers: Vec<&Map<String, Value>> = [
        Some(root),
        root.get("clients").and_then(Value::as_object),
        root.get("models").and_then(Value::as_object),
    ]
    .into_iter()
    .flatten()
    .collect();

    let mut raw_models: Option<&Vec<Value>> = None;
    'outer: for container in containers {
        for key in &aliases {
            if let Some(entry) = container.get(*key) {
                if let Some(arr) = extract_models_from_cache_entry(entry) {
                    raw_models = Some(arr);
                    break 'outer;
                }
            }
        }
    }

    let Some(items) = raw_models else {
        return Vec::new();
    };

    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        if let Some(norm) = normalize_acp_model_option(item) {
            let id_key = norm
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if !id_key.is_empty() && seen.insert(id_key) {
                out.push(norm);
            }
        }
    }
    out
}

fn normalize_acp_model_option(raw: &Value) -> Option<Value> {
    let id = raw
        .get("id")
        .or_else(|| raw.get("modelId"))
        .or_else(|| raw.get("model_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let name = raw
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&id)
        .to_string();
    let description = raw.get("description").and_then(Value::as_str);
    let provider_name = raw
        .get("providerName")
        .or_else(|| raw.get("provider_name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| provider_prefix_from_model_id(&id, description));

    let mut obj = Map::new();
    obj.insert("id".to_string(), Value::String(id.clone()));
    obj.insert("modelId".to_string(), Value::String(id));
    obj.insert("name".to_string(), Value::String(name));
    if let Some(p) = provider_name {
        obj.insert("providerName".to_string(), Value::String(p));
    }
    if let Some(desc) = description {
        obj.insert("description".to_string(), Value::String(desc.to_string()));
    }
    if let Some(efforts) = raw
        .get("supportedReasoningEfforts")
        .or_else(|| raw.get("supported_reasoning_efforts"))
        .cloned()
    {
        if efforts.is_array() {
            obj.insert("supportedReasoningEfforts".to_string(), efforts);
        }
    }
    if let Some(cw) = raw
        .get("contextWindow")
        .or_else(|| raw.get("context_window"))
        .cloned()
    {
        if !cw.is_null() {
            obj.insert("contextWindow".to_string(), cw);
        }
    }
    Some(Value::Object(obj))
}

fn normalize_acp_available_commands(raw_cmds: &[Value]) -> Vec<Value> {
    raw_cmds
        .iter()
        .filter_map(|cmd| {
            let name = cmd.get("name").and_then(Value::as_str)?.to_string();
            let description = cmd
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let input_hint = cmd
                .get("inputHint")
                .or_else(|| cmd.get("input").and_then(|i| i.get("hint")))
                .and_then(Value::as_str)
                .map(str::to_string);
            let mut obj = Map::new();
            obj.insert("name".to_string(), Value::String(name));
            obj.insert("description".to_string(), Value::String(description));
            if let Some(hint) = input_hint {
                obj.insert("inputHint".to_string(), Value::String(hint));
            }
            Some(Value::Object(obj))
        })
        .collect()
}

fn build_acp_session_options_with_live(
    client_id: &str,
    session: Option<&AcpSessionState>,
    live: Option<&AcpSessionLiveMeta>,
) -> Value {
    let models = live
        .filter(|m| !m.available_models.is_empty())
        .map(|m| m.available_models.clone())
        .unwrap_or_else(|| default_acp_models_for_client(client_id));

    let current_model_id = session
        .and_then(|s| s.current_model_id.clone())
        .or_else(|| live.and_then(|m| m.current_model_id.clone()))
        .or_else(|| {
            models
                .first()
                .and_then(|m| m.get("id"))
                .and_then(Value::as_str)
                .map(str::to_string)
        });

    let mut config_options = live
        .filter(|m| !m.config_options.is_empty())
        .map(|m| m.config_options.clone())
        .unwrap_or_else(|| {
            let current_mode = session
                .and_then(|s| s.config_values.get("mode"))
                .or_else(|| live.and_then(|m| m.config_values.get("mode")))
                .and_then(Value::as_str)
                .unwrap_or("default");
            vec![serde_json::json!({
                "id": "mode",
                "name": "Mode",
                "description": "Execution permission mode",
                "category": "mode",
                "type": "select",
                "currentValue": current_mode,
                "options": [
                    { "value": "default", "name": "Default" },
                    { "value": "plan", "name": "Plan" },
                    { "value": "auto", "name": "Auto" },
                ],
            })]
        });

    // Apply any locally cached config_values onto matching config_options entries.
    if let Some(sess) = session {
        for opt in &mut config_options {
            if let Some(id) = opt.get("id").and_then(Value::as_str).map(str::to_string) {
                if let Some(val) = sess.config_values.get(&id) {
                    if let Some(obj) = opt.as_object_mut() {
                        obj.insert("currentValue".to_string(), val.clone());
                    }
                }
            }
        }
    }

    let available_commands = live
        .and_then(|m| m.available_commands.clone())
        .unwrap_or_else(|| default_acp_commands_for_client(client_id));

    let mut result = serde_json::json!({
        "agentDisconnected": live.is_some_and(|m| m.agent_disconnected),
        "needsInitialOptions": false,
        "availableCommands": available_commands,
        "currentModelId": current_model_id,
        "availableModels": models,
        "configOptions": config_options,
    });
    if let Some(model_config_id) = live.and_then(|m| m.model_config_id.as_ref()) {
        result["modelConfigId"] = Value::String(model_config_id.clone());
    }
    if let Some(usage) = live.and_then(|m| m.context_usage.as_ref()) {
        result["contextUsage"] = usage.clone();
    }
    result
}

fn extract_models_and_config_from_session_response(
    resp: &Value,
    meta: &mut AcpSessionLiveMeta,
) {
    if let Some(models_obj) = resp.get("models") {
        if let Some(curr) = models_obj.get("currentModelId").and_then(Value::as_str) {
            meta.current_model_id = Some(curr.to_string());
        }
        if let Some(avail) = models_obj.get("availableModels").and_then(Value::as_array) {
            meta.available_models = avail.iter().filter_map(normalize_acp_model_option).collect();
        }
    }

    if let Some(opts) = resp.get("configOptions").and_then(Value::as_array) {
        meta.config_options = opts.clone();
        for opt in opts {
            if let Some(id) = opt.get("id").and_then(Value::as_str) {
                if let Some(curr) = opt.get("currentValue").cloned() {
                    meta.config_values.insert(id.to_string(), curr);
                }
                let is_model_opt = opt.get("category").and_then(Value::as_str) == Some("model")
                    || id.eq_ignore_ascii_case("model")
                    || id.to_ascii_lowercase().ends_with("_model");
                if is_model_opt && meta.available_models.is_empty() {
                    meta.model_config_id = Some(id.to_string());
                    if let Some(curr) = opt.get("currentValue").and_then(Value::as_str) {
                        meta.current_model_id = Some(curr.to_string());
                    }
                    if let Some(select_opts) = opt.get("options").and_then(Value::as_array) {
                        meta.available_models = select_opts
                            .iter()
                            .filter_map(|so| {
                                let val = so.get("value").and_then(Value::as_str)?;
                                let name = so.get("name").and_then(Value::as_str).unwrap_or(val);
                                Some(serde_json::json!({
                                    "id": val,
                                    "name": name,
                                    "description": so.get("description"),
                                    "providerName": provider_prefix_from_model_id(
                                        val,
                                        so.get("description").and_then(Value::as_str),
                                    ),
                                }))
                            })
                            .collect();
                    }
                }
            }
        }
    }

    if let Some(modes_obj) = resp.get("modes") {
        let current_mode = modes_obj
            .get("currentModeId")
            .and_then(Value::as_str)
            .unwrap_or("default");
        meta.config_values
            .insert("mode".to_string(), Value::String(current_mode.to_string()));
        if !meta
            .config_options
            .iter()
            .any(|o| o.get("id").and_then(Value::as_str) == Some("mode"))
        {
            if let Some(avail_modes) = modes_obj.get("availableModes").and_then(Value::as_array) {
                let select_opts: Vec<Value> = avail_modes
                    .iter()
                    .filter_map(|m| {
                        let id = m.get("id").and_then(Value::as_str)?;
                        let name = m.get("name").and_then(Value::as_str).unwrap_or(id);
                        Some(serde_json::json!({
                            "value": id,
                            "name": name,
                            "description": m.get("description"),
                        }))
                    })
                    .collect();
                if !select_opts.is_empty() {
                    meta.config_options.push(serde_json::json!({
                        "id": "mode",
                        "name": "Mode",
                        "description": "Execution permission mode",
                        "category": "mode",
                        "type": "select",
                        "currentValue": current_mode,
                        "options": select_opts,
                    }));
                }
            }
        }
    }

    if let Some(cmds) = resp.get("availableCommands").and_then(Value::as_array) {
        meta.available_commands = Some(normalize_acp_available_commands(cmds));
    }
}

fn jsonrpc_id_key(id: &Value) -> Option<String> {
    match id {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn map_acp_tool_name(title: &str, kind: Option<&str>, raw_input: Option<&Value>) -> String {
    if let Some(k) = kind {
        match k {
            "execute" => return "ExecCommand".to_string(),
            "read" => return "Read".to_string(),
            "edit" => return "Edit".to_string(),
            "delete" => return "Delete".to_string(),
            "search" => return "Grep".to_string(),
            "fetch" => return "WebFetch".to_string(),
            _ => {}
        }
    }
    if let Some(obj) = raw_input.and_then(Value::as_object) {
        if obj.contains_key("command") || obj.contains_key("cmd") || obj.contains_key("CommandLine") {
            return "ExecCommand".to_string();
        }
        if obj.contains_key("file_path") || obj.contains_key("path") {
            return "Read".to_string();
        }
    }
    let trimmed = title.trim();
    if trimmed.is_empty() {
        "AcpTool".to_string()
    } else {
        trimmed.to_string()
    }
}

fn build_tool_params(title: &str, kind: Option<&str>, raw_input: Option<&Value>, locations: Option<&[Value]>) -> Value {
    let mut params = match raw_input {
        Some(Value::Object(map)) => Value::Object(map.clone()),
        Some(other) => serde_json::json!({ "input": other }),
        None => serde_json::json!({
            "title": title,
            "kind": kind.unwrap_or("other"),
        }),
    };
    if let Some(obj) = params.as_object_mut() {
        if !obj.contains_key("file_path") {
            if let Some(first_path) = locations
                .and_then(|locs| locs.first())
                .and_then(|loc| loc.get("path"))
                .and_then(Value::as_str)
                .filter(|p| !p.trim().is_empty())
            {
                obj.insert("file_path".to_string(), Value::String(first_path.to_string()));
            }
        }
    }
    params
}

fn build_tool_result_value(raw_output: Option<&Value>, content: Option<&Value>, locations: Option<&Value>) -> Value {
    match raw_output {
        Some(Value::Object(map)) => {
            let mut out = map.clone();
            if let Some(c) = content.filter(|v| v.as_array().is_some_and(|a| !a.is_empty())) {
                out.entry("content".to_string()).or_insert_with(|| c.clone());
            }
            if let Some(l) = locations.filter(|v| v.as_array().is_some_and(|a| !a.is_empty())) {
                out.entry("locations".to_string()).or_insert_with(|| l.clone());
            }
            Value::Object(out)
        }
        Some(other) => other.clone(),
        None => {
            let has_c = content.is_some_and(|v| v.as_array().is_some_and(|a| !a.is_empty()));
            let has_l = locations.is_some_and(|v| v.as_array().is_some_and(|a| !a.is_empty()));
            if !has_c && !has_l {
                Value::Null
            } else {
                serde_json::json!({
                    "content": content.cloned().unwrap_or_else(|| Value::Array(Vec::new())),
                    "locations": locations.cloned().unwrap_or_else(|| Value::Array(Vec::new())),
                })
            }
        }
    }
}

fn ensure_round_started(
    stream: &mut AcpTurnStreamState,
    flow_session_id: &str,
    turn_id: &str,
    desired_kind: AcpRoundItemKind,
    events: &DaemonEventBus,
) -> String {
    let need_new_round = match (stream.last_item_kind, &stream.current_round_id) {
        (_, None) => true,
        (Some(AcpRoundItemKind::Tool), Some(_)) if desired_kind == AcpRoundItemKind::Text => true,
        _ => false,
    };

    if need_new_round {
        if let Some(prev_round_id) = stream.current_round_id.take() {
            events.emit(
                "agentic://model-round-completed",
                serde_json::json!({
                    "sessionId": flow_session_id,
                    "turnId": turn_id,
                    "roundId": prev_round_id,
                    "hasToolCalls": stream.current_round_has_tool_calls,
                    "subagentParentInfo": Value::Null,
                }),
            );
        }
        let round_index = stream.round_index;
        stream.round_index += 1;
        let round_id = format!("round_{}_{}", now_unix_secs(), Uuid::new_v4().simple());
        stream.current_round_id = Some(round_id.clone());
        stream.current_round_has_tool_calls = false;
        stream.last_round_text.clear();
        events.emit(
            "agentic://model-round-started",
            serde_json::json!({
                "sessionId": flow_session_id,
                "turnId": turn_id,
                "roundId": round_id,
                "roundIndex": round_index,
                "renderHints": {
                    "disableExploreGrouping": true,
                },
                "subagentParentInfo": Value::Null,
            }),
        );
    }

    stream.last_item_kind = Some(desired_kind);
    if desired_kind == AcpRoundItemKind::Tool {
        stream.current_round_has_tool_calls = true;
    }
    stream.current_round_id.clone().unwrap_or_default()
}

fn close_active_round_if_any(
    stream: &mut AcpTurnStreamState,
    flow_session_id: &str,
    turn_id: &str,
    events: &DaemonEventBus,
) {
    if let Some(round_id) = stream.current_round_id.take() {
        events.emit(
            "agentic://model-round-completed",
            serde_json::json!({
                "sessionId": flow_session_id,
                "turnId": turn_id,
                "roundId": round_id,
                "hasToolCalls": stream.current_round_has_tool_calls,
                "subagentParentInfo": Value::Null,
            }),
        );
    }
    stream.last_item_kind = None;
}

fn handle_session_update_notification(
    coordinator: &AcpLiveCoordinator,
    client_id: &str,
    params: &Value,
    events: &DaemonEventBus,
) {
    let remote_sid = params
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let Some(update) = params.get("update") else {
        return;
    };

    let flow_session_id = coordinator
        .remote_to_flow
        .get(&(client_id.to_string(), remote_sid.to_string()))
        .map(|e| e.value().clone())
        .unwrap_or_else(|| remote_sid.to_string());

    let Some(mut meta_entry) = coordinator.session_meta.get_mut(&flow_session_id) else {
        events.emit(
            "agentic://acp-session-update",
            serde_json::json!({
                "sessionId": flow_session_id,
                "clientId": client_id,
                "update": update,
            }),
        );
        return;
    };

    let turn_id = meta_entry
        .stream
        .turn_id
        .clone()
        .unwrap_or_else(|| "acp-turn".to_string());
    let update_kind = update
        .get("sessionUpdate")
        .and_then(Value::as_str)
        .unwrap_or_default();

    match update_kind {
        "agent_message_chunk" => {
            let text = update
                .get("content")
                .and_then(|c| c.get("text"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if !text.is_empty() {
                let round_id = ensure_round_started(
                    &mut meta_entry.stream,
                    &flow_session_id,
                    &turn_id,
                    AcpRoundItemKind::Text,
                    events,
                );
                if meta_entry.stream.last_round_text.len() < 4096 {
                    let remaining = 4096 - meta_entry.stream.last_round_text.len();
                    if text.len() <= remaining {
                        meta_entry.stream.last_round_text.push_str(&text);
                    } else {
                        let mut end = remaining;
                        while end > 0 && !text.is_char_boundary(end) {
                            end -= 1;
                        }
                        meta_entry.stream.last_round_text.push_str(&text[..end]);
                    }
                }
                events.emit(
                    "agentic://text-chunk",
                    serde_json::json!({
                        "sessionId": flow_session_id,
                        "turnId": turn_id,
                        "roundId": round_id,
                        "text": text,
                        "subagentParentInfo": Value::Null,
                    }),
                );
            }
        }
        "agent_thought_chunk" => {
            let text = update
                .get("content")
                .and_then(|c| c.get("text"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if !text.is_empty() {
                let round_id = ensure_round_started(
                    &mut meta_entry.stream,
                    &flow_session_id,
                    &turn_id,
                    AcpRoundItemKind::Text,
                    events,
                );
                events.emit(
                    "agentic://text-chunk",
                    serde_json::json!({
                        "sessionId": flow_session_id,
                        "turnId": turn_id,
                        "roundId": round_id,
                        "text": text,
                        "contentType": "thinking",
                        "isThinkingEnd": false,
                        "subagentParentInfo": Value::Null,
                    }),
                );
            }
        }
        "tool_call" => {
            let tool_id = update
                .get("toolCallId")
                .and_then(Value::as_str)
                .unwrap_or("acp-tool")
                .to_string();
            let title = update
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("Tool")
                .to_string();
            let kind = update.get("kind").and_then(Value::as_str);
            let raw_input = update.get("rawInput").cloned();
            let tool_name = map_acp_tool_name(&title, kind, raw_input.as_ref());
            let locations = update.get("locations").and_then(Value::as_array).map(Vec::as_slice);
            let params_val = build_tool_params(&title, kind, raw_input.as_ref(), locations);

            meta_entry.stream.tool_calls.insert(
                tool_id.clone(),
                AcpToolSnapshot {
                    title,
                    tool_name: tool_name.clone(),
                    raw_input,
                },
            );

            let round_id = ensure_round_started(
                &mut meta_entry.stream,
                &flow_session_id,
                &turn_id,
                AcpRoundItemKind::Tool,
                events,
            );

            events.emit(
                "agentic://tool-event",
                serde_json::json!({
                    "sessionId": flow_session_id,
                    "turnId": turn_id,
                    "roundId": round_id,
                    "toolEvent": {
                        "event_type": "Started",
                        "tool_id": tool_id,
                        "tool_name": tool_name,
                        "effective_tool_name": tool_name,
                        "params": params_val,
                    },
                    "subagentParentInfo": Value::Null,
                }),
            );

            match update.get("status").and_then(Value::as_str) {
                Some("completed") => {
                    let result_val = build_tool_result_value(
                        update.get("rawOutput"),
                        update.get("content"),
                        update.get("locations"),
                    );
                    events.emit(
                        "agentic://tool-event",
                        serde_json::json!({
                            "sessionId": flow_session_id,
                            "turnId": turn_id,
                            "roundId": round_id,
                            "toolEvent": {
                                "event_type": "Completed",
                                "tool_id": tool_id,
                                "tool_name": tool_name,
                                "effective_tool_name": tool_name,
                                "result": result_val,
                                "duration_ms": 0,
                            },
                            "subagentParentInfo": Value::Null,
                        }),
                    );
                }
                Some("failed") => {
                    let err_text = update
                        .get("rawOutput")
                        .and_then(|v| v.as_str().map(str::to_string).or_else(|| Some(v.to_string())))
                        .unwrap_or_else(|| "ACP tool failed".to_string());
                    events.emit(
                        "agentic://tool-event",
                        serde_json::json!({
                            "sessionId": flow_session_id,
                            "turnId": turn_id,
                            "roundId": round_id,
                            "toolEvent": {
                                "event_type": "Failed",
                                "tool_id": tool_id,
                                "tool_name": tool_name,
                                "effective_tool_name": tool_name,
                                "error": err_text,
                            },
                            "subagentParentInfo": Value::Null,
                        }),
                    );
                }
                _ => {}
            }
        }
        "tool_call_update" => {
            let tool_id = update
                .get("toolCallId")
                .and_then(Value::as_str)
                .unwrap_or("acp-tool")
                .to_string();
            let fields = update.get("fields").unwrap_or(update);
            let prev = meta_entry.stream.tool_calls.get(&tool_id).cloned();
            let title = fields
                .get("title")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| prev.as_ref().map(|p| p.title.clone()))
                .unwrap_or_else(|| tool_id.clone());
            let kind = fields.get("kind").and_then(Value::as_str);
            let raw_input = fields
                .get("rawInput")
                .cloned()
                .or_else(|| prev.as_ref().and_then(|p| p.raw_input.clone()));
            let tool_name = prev
                .as_ref()
                .map(|p| p.tool_name.clone())
                .unwrap_or_else(|| map_acp_tool_name(&title, kind, raw_input.as_ref()));

            meta_entry.stream.tool_calls.insert(
                tool_id.clone(),
                AcpToolSnapshot {
                    title: title.clone(),
                    tool_name: tool_name.clone(),
                    raw_input: raw_input.clone(),
                },
            );

            let round_id = ensure_round_started(
                &mut meta_entry.stream,
                &flow_session_id,
                &turn_id,
                AcpRoundItemKind::Tool,
                events,
            );

            match fields.get("status").and_then(Value::as_str) {
                Some("completed") => {
                    let result_val = build_tool_result_value(
                        fields.get("rawOutput"),
                        fields.get("content"),
                        fields.get("locations"),
                    );
                    events.emit(
                        "agentic://tool-event",
                        serde_json::json!({
                            "sessionId": flow_session_id,
                            "turnId": turn_id,
                            "roundId": round_id,
                            "toolEvent": {
                                "event_type": "Completed",
                                "tool_id": tool_id,
                                "tool_name": tool_name,
                                "effective_tool_name": tool_name,
                                "result": result_val,
                                "duration_ms": 0,
                            },
                            "subagentParentInfo": Value::Null,
                        }),
                    );
                }
                Some("failed") => {
                    let err_text = fields
                        .get("rawOutput")
                        .and_then(|v| v.as_str().map(str::to_string).or_else(|| Some(v.to_string())))
                        .unwrap_or_else(|| "ACP tool failed".to_string());
                    events.emit(
                        "agentic://tool-event",
                        serde_json::json!({
                            "sessionId": flow_session_id,
                            "turnId": turn_id,
                            "roundId": round_id,
                            "toolEvent": {
                                "event_type": "Failed",
                                "tool_id": tool_id,
                                "tool_name": tool_name,
                                "effective_tool_name": tool_name,
                                "error": err_text,
                            },
                            "subagentParentInfo": Value::Null,
                        }),
                    );
                }
                _ => {
                    let locations = fields.get("locations").and_then(Value::as_array).map(Vec::as_slice);
                    let params_val = build_tool_params(&title, kind, raw_input.as_ref(), locations);
                    events.emit(
                        "agentic://tool-event",
                        serde_json::json!({
                            "sessionId": flow_session_id,
                            "turnId": turn_id,
                            "roundId": round_id,
                            "toolEvent": {
                                "event_type": "Started",
                                "tool_id": tool_id,
                                "tool_name": tool_name,
                                "effective_tool_name": tool_name,
                                "params": params_val,
                            },
                            "subagentParentInfo": Value::Null,
                        }),
                    );
                }
            }
        }
        "available_commands_update" => {
            if let Some(cmds) = update.get("availableCommands").and_then(Value::as_array) {
                let normalized = normalize_acp_available_commands(cmds);
                meta_entry.available_commands = Some(normalized.clone());
                events.emit(
                    "agentic://acp-available-commands-updated",
                    serde_json::json!({
                        "sessionId": flow_session_id,
                        "clientId": client_id,
                        "commands": normalized,
                    }),
                );
            }
        }
        "config_option_update" => {
            if let Some(opts) = update.get("configOptions").and_then(Value::as_array) {
                meta_entry.config_options = opts.clone();
                for opt in opts {
                    if let (Some(id), Some(curr)) = (
                        opt.get("id").and_then(Value::as_str),
                        opt.get("currentValue").cloned(),
                    ) {
                        meta_entry.config_values.insert(id.to_string(), curr);
                    }
                }
                events.emit(
                    "agentic://acp-session-options-changed",
                    serde_json::json!({
                        "sessionId": flow_session_id,
                        "clientId": client_id,
                    }),
                );
            }
        }
        "current_mode_update" => {
            if let Some(mode_id) = update.get("currentModeId").and_then(Value::as_str) {
                meta_entry
                    .config_values
                    .insert("mode".to_string(), Value::String(mode_id.to_string()));
                for opt in &mut meta_entry.config_options {
                    if opt.get("id").and_then(Value::as_str) == Some("mode") {
                        if let Some(obj) = opt.as_object_mut() {
                            obj.insert(
                                "currentValue".to_string(),
                                Value::String(mode_id.to_string()),
                            );
                        }
                    }
                }
                events.emit(
                    "agentic://acp-session-options-changed",
                    serde_json::json!({
                        "sessionId": flow_session_id,
                        "clientId": client_id,
                    }),
                );
            }
        }
        "plan" => {
            let entries = update
                .get("entries")
                .cloned()
                .unwrap_or_else(|| Value::Array(Vec::new()));
            events.emit(
                "agentic://acp-plan-updated",
                serde_json::json!({
                    "sessionId": flow_session_id,
                    "turnId": turn_id,
                    "clientId": client_id,
                    "entries": entries,
                }),
            );
        }
        "usage_update" => {
            let used = update.get("used").and_then(Value::as_u64).unwrap_or(0);
            let size = update.get("size").and_then(Value::as_u64).unwrap_or(0);
            let cost = update.get("cost").cloned();
            let usage_obj = serde_json::json!({
                "used": used,
                "size": size,
                "cost": cost,
            });
            meta_entry.context_usage = Some(usage_obj);
            events.emit(
                "agentic://acp-context-usage-updated",
                serde_json::json!({
                    "sessionId": flow_session_id,
                    "turnId": turn_id,
                    "clientId": client_id,
                    "used": used,
                    "size": size,
                    "cost": cost,
                    "subagentParentInfo": Value::Null,
                }),
            );
        }
        _ => {
            events.emit(
                "agentic://acp-session-update",
                serde_json::json!({
                    "sessionId": flow_session_id,
                    "clientId": client_id,
                    "turnId": turn_id,
                    "update": update,
                }),
            );
        }
    }
}

fn is_readonly_acp_permission_params(params: &Value) -> bool {
    let tool_call = params.get("toolCall");
    let kind = tool_call
        .and_then(|tc| tc.get("kind"))
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase());
    match kind.as_deref() {
        Some("read" | "search" | "fetch" | "think") => return true,
        Some("edit" | "delete" | "move") => return false,
        _ => {}
    }
    if let Some(cmd) = tool_call
        .and_then(|tc| tc.get("rawInput"))
        .and_then(|ri| {
            ["command", "cmd", "commandLine", "CommandLine"]
                .iter()
                .find_map(|k| ri.get(*k).and_then(Value::as_str))
        })
    {
        return matches!(
            flint_kernel::shell::classify_command_safety(cmd),
            flint_kernel::shell::CommandSafety::SafeReadOnly
        );
    }
    false
}

fn select_permission_option_id(
    options: &[Value],
    preferred_kinds: &[&str],
) -> Option<String> {
    for kind in preferred_kinds {
        if let Some(opt_id) = options.iter().find_map(|opt| {
            let opt_kind = opt.get("kind").and_then(Value::as_str)?;
            if opt_kind == *kind {
                opt.get("optionId").and_then(Value::as_str).map(str::to_string)
            } else {
                None
            }
        }) {
            return Some(opt_id);
        }
    }
    options
        .first()
        .and_then(|opt| opt.get("optionId").and_then(Value::as_str).map(str::to_string))
}

fn handle_incoming_permission_request(
    coordinator: &Arc<AcpLiveCoordinator>,
    client_id: &str,
    permission_mode: &str,
    write_tx: &mpsc::UnboundedSender<String>,
    req_id: Value,
    params: &Value,
    events: &DaemonEventBus,
) {
    let remote_sid = params
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let flow_session_id = coordinator
        .remote_to_flow
        .get(&(client_id.to_string(), remote_sid.to_string()))
        .map(|e| e.value().clone())
        .unwrap_or_else(|| remote_sid.to_string());
    let options: Vec<Value> = params
        .get("options")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let send_response = |tx: &mpsc::UnboundedSender<String>, id: Value, outcome: Value| {
        let frame = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "outcome": outcome },
        });
        if let Ok(line) = serde_json::to_string(&frame) {
            let _ = tx.send(line);
        }
    };

    match permission_mode {
        "allow_once" => {
            let outcome = match select_permission_option_id(&options, &["allow_once", "allow_always"]) {
                Some(opt_id) => serde_json::json!({ "outcome": "selected", "optionId": opt_id }),
                None => serde_json::json!({ "outcome": "cancelled" }),
            };
            send_response(write_tx, req_id, outcome);
            return;
        }
        "reject_once" => {
            let outcome = match select_permission_option_id(&options, &["reject_once", "reject_always"]) {
                Some(opt_id) => serde_json::json!({ "outcome": "selected", "optionId": opt_id }),
                None => serde_json::json!({ "outcome": "cancelled" }),
            };
            send_response(write_tx, req_id, outcome);
            return;
        }
        "read_only" | "readonly" => {
            let allowed = is_readonly_acp_permission_params(params);
            let preferred: &[&str] = if allowed {
                &["allow_once", "allow_always"]
            } else {
                &["reject_once", "reject_always"]
            };
            let outcome = match select_permission_option_id(&options, preferred) {
                Some(opt_id) => serde_json::json!({ "outcome": "selected", "optionId": opt_id }),
                None => serde_json::json!({ "outcome": "cancelled" }),
            };
            send_response(write_tx, req_id, outcome);
            return;
        }
        _ => {}
    }

    let permission_id = format!("acp_permission_{}", Uuid::new_v4().simple());
    let (tx, rx) = oneshot::channel::<AcpPermissionDecision>();
    coordinator.pending_permissions.insert(
        permission_id.clone(),
        PendingAcpPermission {
            client_id: client_id.to_string(),
            sender: tx,
        },
    );

    events.emit(
        "backend-event-acppermissionrequest",
        serde_json::json!({
            "permissionId": permission_id,
            "sessionId": flow_session_id,
            "toolCall": params.get("toolCall").cloned().unwrap_or(Value::Null),
            "options": options,
        }),
    );

    let coord_wait = Arc::clone(coordinator);
    let write_tx = write_tx.clone();
    tokio::spawn(async move {
        let decision = tokio::time::timeout(
            Duration::from_secs(ACP_PERMISSION_TIMEOUT_SECS),
            rx,
        )
        .await;
        coord_wait.pending_permissions.remove(&permission_id);
        let outcome = match decision {
            Ok(Ok(d)) => {
                if let Some(opt_id) = d.option_id.filter(|s| !s.trim().is_empty()) {
                    serde_json::json!({ "outcome": "selected", "optionId": opt_id })
                } else if d.approve {
                    match select_permission_option_id(&options, &["allow_once", "allow_always"]) {
                        Some(opt_id) => {
                            serde_json::json!({ "outcome": "selected", "optionId": opt_id })
                        }
                        None => serde_json::json!({ "outcome": "cancelled" }),
                    }
                } else {
                    match select_permission_option_id(&options, &["reject_once", "reject_always"]) {
                        Some(opt_id) => {
                            serde_json::json!({ "outcome": "selected", "optionId": opt_id })
                        }
                        None => serde_json::json!({ "outcome": "cancelled" }),
                    }
                }
            }
            _ => serde_json::json!({ "outcome": "cancelled" }),
        };
        let frame = serde_json::json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": { "outcome": outcome },
        });
        if let Ok(line) = serde_json::to_string(&frame) {
            let _ = write_tx.send(line);
        }
    });
}

fn cancel_pending_permissions_for_client(coordinator: &AcpLiveCoordinator, client_id: &str) {
    let ids: Vec<String> = coordinator
        .pending_permissions
        .iter()
        .filter(|e| e.value().client_id == client_id)
        .map(|e| e.key().clone())
        .collect();
    for pid in ids {
        if let Some((_, pending)) = coordinator.pending_permissions.remove(&pid) {
            let _ = pending.sender.send(AcpPermissionDecision {
                approve: false,
                option_id: None,
            });
        }
    }
}

impl AcpLiveClient {
    #[allow(clippy::too_many_arguments)]
    fn from_streams<R, W>(
        client_id: String,
        permission_mode: String,
        reader: R,
        mut writer: W,
        child: Option<Child>,
        stderr_task: Option<tokio::task::JoinHandle<()>>,
        stderr_tail: Arc<std::sync::Mutex<Vec<String>>>,
        coordinator: Arc<AcpLiveCoordinator>,
        events: DaemonEventBus,
    ) -> Arc<Self>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let (write_tx, mut write_rx) = mpsc::unbounded_channel::<String>();
        let pending_requests: Arc<DashMap<String, oneshot::Sender<Result<Value, AcpRpcError>>>> =
            Arc::new(DashMap::new());

        let writer_task = tokio::spawn(async move {
            while let Some(mut line) = write_rx.recv().await {
                if !line.ends_with('\n') {
                    line.push('\n');
                }
                if writer.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                if writer.flush().await.is_err() {
                    break;
                }
            }
        });

        let client = Arc::new(Self {
            client_id: client_id.clone(),
            write_tx: write_tx.clone(),
            next_req_id: AtomicU64::new(1),
            pending_requests: Arc::clone(&pending_requests),
            child: Mutex::new(child),
            reader_task: Mutex::new(None),
            writer_task: Mutex::new(Some(writer_task)),
            stderr_task: Mutex::new(stderr_task),
            stderr_tail: Arc::clone(&stderr_tail),
            alive: AtomicBool::new(true),
        });

        let client_weak = Arc::downgrade(&client);
        let reader_task = tokio::spawn(async move {
            let mut lines = BufReader::new(reader).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                let method = msg.get("method").and_then(Value::as_str);
                let id_val = msg.get("id").filter(|v| !v.is_null()).cloned();

                match (method, id_val) {
                    (None, Some(id)) => {
                        if let Some(key) = jsonrpc_id_key(&id) {
                            if let Some((_, waiter)) = pending_requests.remove(&key) {
                                if let Some(err_obj) = msg.get("error").filter(|v| !v.is_null()) {
                                    let code = err_obj
                                        .get("code")
                                        .and_then(Value::as_i64)
                                        .unwrap_or(-32000);
                                    let message = err_obj
                                        .get("message")
                                        .and_then(Value::as_str)
                                        .unwrap_or("ACP JSON-RPC error")
                                        .to_string();
                                    let data = err_obj.get("data").cloned();
                                    let _ = waiter.send(Err(AcpRpcError {
                                        code,
                                        message,
                                        data,
                                    }));
                                } else {
                                    let result = msg.get("result").cloned().unwrap_or(Value::Null);
                                    let _ = waiter.send(Ok(result));
                                }
                            }
                        }
                    }
                    (Some(m), Some(req_id)) => {
                        let params = msg.get("params").unwrap_or(&Value::Null);
                        if m == "session/request_permission" {
                            handle_incoming_permission_request(
                                &coordinator,
                                &client_id,
                                &permission_mode,
                                &write_tx,
                                req_id,
                                params,
                                &events,
                            );
                        } else {
                            let err_frame = serde_json::json!({
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "error": {
                                    "code": -32601,
                                    "message": format!("Unsupported client method '{m}'"),
                                }
                            });
                            if let Ok(raw) = serde_json::to_string(&err_frame) {
                                let _ = write_tx.send(raw);
                            }
                        }
                    }
                    (Some(m), None) => {
                        if m == "session/update" {
                            let params = msg.get("params").unwrap_or(&Value::Null);
                            handle_session_update_notification(
                                &coordinator,
                                &client_id,
                                params,
                                &events,
                            );
                        }
                    }
                    (None, None) => {}
                }
            }

            // Stream ended: mark dead and fail all pending RPC waiters cleanly.
            if let Some(c) = client_weak.upgrade() {
                c.alive.store(false, Ordering::Release);
            }
            let stderr_summary = stderr_tail
                .lock()
                .map(|lines| lines.join(" | "))
                .unwrap_or_default();
            let close_msg = if stderr_summary.trim().is_empty() {
                "ACP agent process closed output stream".to_string()
            } else {
                format!("ACP agent process closed output stream (stderr: {stderr_summary})")
            };
            let keys: Vec<String> = pending_requests.iter().map(|e| e.key().clone()).collect();
            for key in keys {
                if let Some((_, waiter)) = pending_requests.remove(&key) {
                    let _ = waiter.send(Err(AcpRpcError {
                        code: -32000,
                        message: close_msg.clone(),
                        data: None,
                    }));
                }
            }
            cancel_pending_permissions_for_client(&coordinator, &client_id);
            for mut entry in coordinator.session_meta.iter_mut() {
                if entry.value().client_id == client_id {
                    entry.value_mut().agent_disconnected = true;
                }
            }
            if coordinator
                .live_clients
                .get(&client_id)
                .is_some_and(|cur| client_weak.upgrade().is_some_and(|c| Arc::ptr_eq(&cur, &c)))
            {
                coordinator.live_clients.remove(&client_id);
                events.emit(
                    "acp://client-status-changed",
                    serde_json::json!({ "clientId": client_id, "status": "stopped" }),
                );
            }
        });

        if let Ok(mut guard) = client.reader_task.try_lock() {
            *guard = Some(reader_task);
        }
        client
    }

    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Acquire)
    }

    fn stderr_summary(&self) -> String {
        self.stderr_tail
            .lock()
            .map(|lines| lines.join(" | "))
            .unwrap_or_default()
    }

    async fn send_request(
        &self,
        method: &str,
        params: Value,
        timeout_secs: Option<u64>,
    ) -> Result<Value, AcpRpcError> {
        if !self.is_alive() {
            return Err(AcpRpcError {
                code: -32000,
                message: format!("ACP client '{}' is not running", self.client_id),
                data: None,
            });
        }

        let id_num = self.next_req_id.fetch_add(1, Ordering::Relaxed);
        let id_key = id_num.to_string();
        let (tx, rx) = oneshot::channel();
        self.pending_requests.insert(id_key.clone(), tx);

        let frame = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id_num,
            "method": method,
            "params": params,
        });
        let raw = serde_json::to_string(&frame).map_err(|e| {
            self.pending_requests.remove(&id_key);
            AcpRpcError {
                code: -32603,
                message: format!("Failed to serialize ACP request '{method}': {e}"),
                data: None,
            }
        })?;
        if self.write_tx.send(raw).is_err() {
            self.pending_requests.remove(&id_key);
            return Err(AcpRpcError {
                code: -32000,
                message: format!("ACP client '{}' stdin writer closed", self.client_id),
                data: None,
            });
        }

        match timeout_secs {
            Some(secs) => match tokio::time::timeout(Duration::from_secs(secs), rx).await {
                Ok(Ok(inner)) => inner,
                Ok(Err(_)) => Err(AcpRpcError {
                    code: -32000,
                    message: format!("ACP request '{method}' waiter dropped"),
                    data: None,
                }),
                Err(_) => {
                    self.pending_requests.remove(&id_key);
                    Err(AcpRpcError {
                        code: -32000,
                        message: format!("ACP request '{method}' timed out after {secs}s"),
                        data: None,
                    })
                }
            },
            None => match rx.await {
                Ok(inner) => inner,
                Err(_) => Err(AcpRpcError {
                    code: -32000,
                    message: format!("ACP request '{method}' waiter dropped"),
                    data: None,
                }),
            },
        }
    }

    fn send_notification(&self, method: &str, params: Value) -> Result<(), String> {
        if !self.is_alive() {
            return Err(format!("ACP client '{}' is not running", self.client_id));
        }
        let frame = serde_json::json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        let raw = serde_json::to_string(&frame)
            .map_err(|e| format!("Failed to serialize ACP notification '{method}': {e}"))?;
        self.write_tx
            .send(raw)
            .map_err(|_| format!("ACP client '{}' stdin writer closed", self.client_id))
    }

    async fn shutdown(&self, reason: &str) {
        self.alive.store(false, Ordering::Release);
        let keys: Vec<String> = self
            .pending_requests
            .iter()
            .map(|e| e.key().clone())
            .collect();
        for key in keys {
            if let Some((_, waiter)) = self.pending_requests.remove(&key) {
                let _ = waiter.send(Err(AcpRpcError {
                    code: -32000,
                    message: reason.to_string(),
                    data: None,
                }));
            }
        }
        if let Some(handle) = self.reader_task.lock().await.take() {
            handle.abort();
        }
        if let Some(handle) = self.writer_task.lock().await.take() {
            handle.abort();
        }
        if let Some(handle) = self.stderr_task.lock().await.take() {
            handle.abort();
        }
        if let Some(mut child) = self.child.lock().await.take() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
    }
}

async fn ensure_acp_live_client(
    store: &Arc<InfraExtStore>,
    client_id: &str,
    cwd: Option<&Path>,
    events: &DaemonEventBus,
) -> Result<(Arc<AcpLiveClient>, Option<String>), String> {
    let preloaded_cfg = load_acp_config_value(store).await;
    let app_config_path = store.config_store.path().to_path_buf();
    let spec = resolve_acp_launch_spec(
        store.base_dir(),
        client_id,
        preloaded_cfg.as_ref(),
        Some(&app_config_path),
    );
    if let Some(existing) = store.acp_live.live_clients.get(client_id).map(|e| e.clone()) {
        if existing.is_alive() {
            return Ok((existing, spec.ok().and_then(|s| s.default_model)));
        }
        store.acp_live.live_clients.remove(client_id);
    }

    let connect_lock = store.acp_live.connect_lock_for(client_id);
    let _connect_guard = connect_lock.lock().await;

    if let Some(existing) = store.acp_live.live_clients.get(client_id).map(|e| e.clone()) {
        if existing.is_alive() {
            return Ok((existing, spec.ok().and_then(|s| s.default_model)));
        }
        store.acp_live.live_clients.remove(client_id);
    }

    let spec = match spec {
        Ok(s) => s,
        Err(err) => {
            store
                .acp_runtime
                .lock()
                .await
                .client_statuses
                .insert(client_id.to_string(), "failed".to_string());
            events.emit(
                "acp://client-status-changed",
                serde_json::json!({
                    "clientId": client_id,
                    "status": "failed",
                    "error": err,
                }),
            );
            return Err(err);
        }
    };

    {
        store
            .acp_runtime
            .lock()
            .await
            .client_statuses
            .insert(client_id.to_string(), "starting".to_string());
    }
    events.emit(
        "acp://client-status-changed",
        serde_json::json!({ "clientId": client_id, "status": "starting" }),
    );

    let mut cmd = TokioCommand::new(&spec.program);
    cmd.args(&spec.args)
        .envs(&spec.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(dir) = cwd.filter(|p| p.is_dir()) {
        cmd.current_dir(dir);
    }
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            let msg = format!(
                "Failed to spawn ACP client '{client_id}' ({}): {err}",
                spec.program.display()
            );
            store
                .acp_runtime
                .lock()
                .await
                .client_statuses
                .insert(client_id.to_string(), "failed".to_string());
            events.emit(
                "acp://client-status-changed",
                serde_json::json!({
                    "clientId": client_id,
                    "status": "failed",
                    "error": msg,
                }),
            );
            return Err(msg);
        }
    };

    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| format!("ACP client '{client_id}' stdin unavailable"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| format!("ACP client '{client_id}' stdout unavailable"))?;
    let stderr_tail = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let stderr_task = child.stderr.take().map(|stderr| {
        let tail = Arc::clone(&stderr_tail);
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Ok(mut buf) = tail.lock() {
                    if buf.len() >= ACP_STDERR_TAIL_LINES {
                        buf.remove(0);
                    }
                    buf.push(trimmed.to_string());
                }
            }
        })
    });

    let client = AcpLiveClient::from_streams(
        client_id.to_string(),
        spec.permission_mode,
        stdout,
        stdin,
        Some(child),
        stderr_task,
        stderr_tail,
        Arc::clone(&store.acp_live),
        events.clone(),
    );

    let init_params = serde_json::json!({
        "protocolVersion": 1,
        "clientCapabilities": {
            "fs": {
                "readTextFile": false,
                "writeTextFile": false,
            },
            "terminal": false,
        },
        "clientInfo": {
            "name": "flint-daemon",
            "version": store.app_version,
        },
    });

    if let Err(err) = client
        .send_request("initialize", init_params, Some(ACP_RPC_TIMEOUT_SECS))
        .await
    {
        let tail = client.stderr_summary();
        client.shutdown("ACP initialize failed").await;
        let msg = if tail.is_empty() {
            format!("ACP client '{client_id}' initialize failed: {}", err.display_message())
        } else {
            format!(
                "ACP client '{client_id}' initialize failed: {} (stderr: {tail})",
                err.display_message()
            )
        };
        store
            .acp_runtime
            .lock()
            .await
            .client_statuses
            .insert(client_id.to_string(), "failed".to_string());
        events.emit(
            "acp://client-status-changed",
            serde_json::json!({
                "clientId": client_id,
                "status": "failed",
                "error": msg,
            }),
        );
        return Err(msg);
    }

    store
        .acp_live
        .live_clients
        .insert(client_id.to_string(), Arc::clone(&client));
    Ok((client, spec.default_model))
}

// ─── Section 4 Implementations: Config, Diagnostics, Packs, Preview, Control ─

/// Diagnose the persisted document, not ConfigStore's (possibly defaulted) in-memory view.
async fn global_config_health(path: &Path) -> Value {
    use openbitfun_core::service::config::types::{validate_current_config_value, GlobalConfig};

    let failure = |code: &str, message: String| {
        serde_json::json!({
            "healthy": false, "path": path,
            "diagnostics": [{ "code": code, "severity": "error", "message": message }],
        })
    };
    let bytes = match tokio::fs::read(path).await {
        Ok(bytes) => bytes,
        Err(err) => {
            let code = if err.kind() == std::io::ErrorKind::NotFound {
                "missing_file"
            } else {
                "unreadable_file"
            };
            return failure(code, format!("Cannot read the global configuration: {err}"));
        }
    };
    let document: Value = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(err) => {
            return failure(
                "invalid_json",
                format!(
                    "Invalid JSON at line {}, column {}",
                    err.line(),
                    err.column()
                ),
            )
        }
    };
    if let Err(err) = validate_current_config_value(&document, "Global configuration") {
        return failure("invalid_schema", err);
    }
    let mut validation = validate_config_value(&document);
    if validation["valid"] == true && GlobalConfig::deserialize(&document).is_err() {
        // Deserializer errors can quote persisted values, including credentials.
        return failure(
            "invalid_schema",
            "A configuration field has the wrong type or is missing".into(),
        );
    }
    serde_json::json!({
        "healthy": validation["valid"],
        "path": path,
        "diagnostics": validation["diagnostics"].take(),
    })
}

fn validate_config_value(config: &Value) -> Value {
    let mut errors = Vec::<Value>::new();
    let mut warnings = Vec::<Value>::new();
    let mut diagnostics = Vec::<Value>::new();

    let Some(root) = config.as_object() else {
        let err = serde_json::json!({
            "path": "",
            "message": "Configuration root must be a JSON object",
            "code": "invalid_root",
        });
        errors.push(err);
        diagnostics.push(serde_json::json!({
            "path": "",
            "message": "Configuration root must be a JSON object",
            "code": "invalid_root",
            "severity": "error",
            "recoverability": "defaults_used",
        }));
        return serde_json::json!({
            "valid": false,
            "errors": errors,
            "warnings": warnings,
            "diagnostics": diagnostics,
        });
    };

    if let Some(ai) = root.get("ai") {
        if !ai.is_object() {
            errors.push(serde_json::json!({
                "path": "ai",
                "message": "'ai' section must be an object",
                "code": "invalid_type",
            }));
            diagnostics.push(serde_json::json!({
                "path": "ai",
                "message": "'ai' section must be an object",
                "code": "invalid_type",
                "severity": "error",
                "recoverability": "defaults_used",
            }));
        } else if let Some(models) = ai.get("models") {
            if !models.is_array() {
                errors.push(serde_json::json!({
                    "path": "ai.models",
                    "message": "'ai.models' must be an array",
                    "code": "invalid_type",
                }));
                diagnostics.push(serde_json::json!({
                    "path": "ai.models",
                    "message": "'ai.models' must be an array",
                    "code": "invalid_type",
                    "severity": "error",
                    "recoverability": "defaults_used",
                }));
            }
        }
    }

    let app_log_level = root
        .get("app")
        .and_then(|a| a.get("logging"))
        .and_then(|l| l.get("level"))
        .and_then(Value::as_str);
    let legacy_log_level = root
        .get("logging")
        .and_then(|l| l.get("level"))
        .and_then(Value::as_str);
    if let Some((level_path, level)) = app_log_level
        .map(|l| ("app.logging.level", l))
        .or_else(|| legacy_log_level.map(|l| ("logging.level", l)))
    {
        let valid_levels = ["trace", "debug", "info", "warn", "error", "off"];
        if !valid_levels.contains(&level.to_ascii_lowercase().as_str()) {
            warnings.push(serde_json::json!({
                "path": level_path,
                "message": format!("Unknown logging level '{level}'"),
                "code": "unknown_log_level",
            }));
            diagnostics.push(serde_json::json!({
                "path": level_path,
                "message": format!("Unknown logging level '{level}'"),
                "code": "unknown_log_level",
                "severity": "warning",
                "recoverability": "auto_fix",
            }));
        }
    }

    serde_json::json!({
        "valid": errors.is_empty(),
        "errors": errors,
        "warnings": warnings,
        "diagnostics": diagnostics,
    })
}

fn read_character_pack_descriptor(pack_path: &Path) -> Option<Value> {
    let dir_name = pack_path
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let stem = pack_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(dir_name);

    let manifest_val = if pack_path.is_dir() {
        ["manifest.json", "pack.json"]
            .iter()
            .find_map(|file| {
                fs::read_to_string(pack_path.join(file))
                    .ok()
                    .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            })
            .unwrap_or(Value::Null)
    } else if pack_path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("zip"))
    {
        Value::Null
    } else {
        return None;
    };

    let id = manifest_val
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(stem)
        .to_string();
    let display_name = manifest_val
        .get("displayName")
        .or_else(|| manifest_val.get("name"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&id)
        .to_string();
    let description = manifest_val
        .get("description")
        .and_then(Value::as_str)
        .map(str::to_string);
    let character_count = manifest_val
        .get("characterCount")
        .and_then(Value::as_u64)
        .or_else(|| {
            manifest_val
                .get("characters")
                .and_then(Value::as_array)
                .map(|a| a.len() as u64)
        })
        .unwrap_or(1);
    let states: Vec<String> = manifest_val
        .get("states")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .filter(|v: &Vec<String>| !v.is_empty())
        .unwrap_or_else(|| {
            DEFAULT_CHARACTER_STATES
                .iter()
                .map(|s| (*s).to_string())
                .collect()
        });
    let has_textures = manifest_val
        .get("hasTextures")
        .and_then(Value::as_bool)
        .unwrap_or_else(|| pack_path.join("textures").is_dir());
    let encoding = manifest_val
        .get("encoding")
        .and_then(Value::as_str)
        .unwrap_or("json");

    Some(serde_json::json!({
        "id": id,
        "displayName": display_name,
        "description": description,
        "source": "user",
        "packagePath": strip_windows_verbatim(pack_path.to_path_buf()),
        "characterCount": character_count,
        "states": states,
        "hasTextures": has_textures,
        "encoding": encoding,
    }))
}

fn list_character_packs_sync(base_dir: &Path) -> Vec<Value> {
    let mut packs = Vec::new();
    let mut seen_ids = HashSet::new();
    for dir_name in ["character_packs", "character-packs"] {
        let root = base_dir.join(dir_name);
        if !root.is_dir() {
            continue;
        }
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
        paths.sort();
        for p in paths {
            if let Some(desc) = read_character_pack_descriptor(&p) {
                let id = desc
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                if seen_ids.insert(id) {
                    packs.push(desc);
                }
            }
        }
    }
    packs
}

fn copy_dir_all_sync(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst)
        .map_err(|e| format!("Failed to create directory '{}': {e}", dst.display()))?;
    let entries = fs::read_dir(src)
        .map_err(|e| format!("Failed to read directory '{}': {e}", src.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("Failed to read entry: {e}"))?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        let ft = entry
            .file_type()
            .map_err(|e| format!("Failed to inspect '{}': {e}", from.display()))?;
        if ft.is_dir() {
            copy_dir_all_sync(&from, &to)?;
        } else if ft.is_file() {
            fs::copy(&from, &to)
                .map_err(|e| format!("Failed to copy '{}': {e}", from.display()))?;
        }
    }
    Ok(())
}

fn import_character_pack_sync(base_dir: &Path, source: &Path) -> Result<Value, String> {
    if !source.exists() {
        return Err(format!(
            "Character pack source does not exist: '{}'",
            source.display()
        ));
    }
    let packs_root = base_dir.join("character_packs");
    fs::create_dir_all(&packs_root)
        .map_err(|e| format!("Failed to create character_packs directory: {e}"))?;

    let stem = source
        .file_stem()
        .and_then(|s| s.to_str())
        .map(sanitize_id)
        .unwrap_or_else(|| format!("pack-{}", Uuid::new_v4().simple()));

    let target = if source.is_dir() {
        let dest = generate_unique_sibling(&packs_root.join(&stem));
        copy_dir_all_sync(source, &dest)?;
        if !dest.join("manifest.json").exists() && !dest.join("pack.json").exists() {
            let manifest = serde_json::json!({
                "id": stem,
                "displayName": stem,
                "characterCount": 1,
                "states": DEFAULT_CHARACTER_STATES,
                "hasTextures": dest.join("textures").is_dir(),
                "encoding": "json",
            });
            atomic_write_json(&dest.join("manifest.json"), &manifest)?;
        }
        dest
    } else if source.is_file() {
        let ext = source
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("zip");
        let dest = generate_unique_sibling(&packs_root.join(format!("{stem}.{ext}")));
        fs::copy(source, &dest)
            .map_err(|e| format!("Failed to import character pack file: {e}"))?;
        dest
    } else {
        return Err("Character pack source must be a directory or archive file".to_string());
    };

    read_character_pack_descriptor(&target)
        .ok_or_else(|| format!("Failed to load imported character pack '{}'", target.display()))
}

fn ensure_within_character_packs(base_dir: &Path, target: &Path) -> Result<PathBuf, String> {
    let canonical_target = fs::canonicalize(target)
        .map_err(|e| format!("Character pack path does not exist '{}': {e}", target.display()))?;
    for sub in ["character_packs", "character-packs"] {
        let root = base_dir.join(sub);
        if let Ok(canonical_root) = fs::canonicalize(&root) {
            if canonical_target.starts_with(&canonical_root) && canonical_target != canonical_root {
                return Ok(canonical_target);
            }
        }
    }
    Err("Character pack path is outside the managed character_packs directory".to_string())
}

fn product_control_catalog_items() -> Vec<Value> {
    vec![
        serde_json::json!({
            "capabilityId": "setting.application.general",
            "title": "Application General Settings",
            "options": [
                { "optionId": "prevent-sleep", "type": "boolean", "configPath": "app.prevent_sleep", "defaultValue": false },
                { "optionId": "launch-at-login", "type": "boolean", "configPath": "system.launch_at_login", "defaultValue": false },
                { "optionId": "language", "type": "string", "configPath": "app.language" },
            ],
            "operations": [],
        }),
        serde_json::json!({
            "capabilityId": "setting.appearance.theme",
            "title": "Appearance & Theme",
            "options": [
                { "optionId": "theme", "type": "string", "configPath": "appearance.theme" },
            ],
            "operations": [],
        }),
        serde_json::json!({
            "capabilityId": "setting.logging",
            "title": "Logging",
            "options": [
                { "optionId": "level", "type": "string", "configPath": "logging.level" },
            ],
            "operations": [],
        }),
    ]
}

fn product_control_option_config_path(capability_id: &str, option_id: &str) -> String {
    match (capability_id, option_id) {
        ("setting.application.general", "prevent-sleep") => "app.prevent_sleep".to_string(),
        ("setting.application.general", "launch-at-login") => "system.launch_at_login".to_string(),
        ("setting.application.general", "language") => "app.language".to_string(),
        ("setting.appearance.theme", "theme") => "appearance.theme".to_string(),
        ("setting.logging", "level") => "logging.level".to_string(),
        _ => format!(
            "product_control.{}.{}",
            sanitize_id(capability_id),
            sanitize_id(option_id)
        ),
    }
}

#[cfg(any(target_os = "windows", test))]
const WINDOWS_CLIPBOARD_PS_SCRIPT: &str = concat!(
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ",
    "Add-Type -AssemblyName System.Windows.Forms; ",
    "$files = @(); ",
    "if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) { ",
    "  $files = @([System.Windows.Forms.Clipboard]::GetFileDropList()); ",
    "}; ",
    "$isCut = $false; ",
    "$data = [System.Windows.Forms.Clipboard]::GetDataObject(); ",
    "if ($null -ne $data -and $data.GetDataPresent('Preferred DropEffect')) { ",
    "  $stream = $data.GetData('Preferred DropEffect'); ",
    "  if ($stream -is [System.IO.MemoryStream]) { ",
    "    $bytes = $stream.ToArray(); ",
    "    if ($bytes.Length -ge 1 -and (($bytes[0] -band 2) -ne 0)) { $isCut = $true } ",
    "  } ",
    "}; ",
    "Write-Output ('IS_CUT=' + $(if ($isCut) { '1' } else { '0' })); ",
    "foreach ($f in $files) { if ($f) { Write-Output $f } }"
);

#[cfg(any(target_os = "windows", test))]
fn parse_windows_clipboard_output(stdout: &str) -> (Vec<String>, bool) {
    let mut is_cut = false;
    let mut files = Vec::new();
    let mut saw_header = false;
    for raw_line in stdout.lines() {
        let trimmed = raw_line.trim_matches(['\r', '\n']).trim();
        if trimmed.is_empty() {
            continue;
        }
        if !saw_header {
            if let Some(flag) = trimmed.strip_prefix("IS_CUT=") {
                let flag = flag.trim();
                is_cut = flag == "1" || flag.eq_ignore_ascii_case("true");
                saw_header = true;
                continue;
            }
            saw_header = true;
        }
        files.push(trimmed.to_string());
    }
    (files, is_cut)
}

fn read_windows_clipboard_files() -> (Vec<String>, bool) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let output = Command::new("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-STA",
                "-Command",
                WINDOWS_CLIPBOARD_PS_SCRIPT,
            ])
            .creation_flags(0x0800_0000)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output();
        if let Ok(out) = output {
            if out.status.success() {
                return parse_windows_clipboard_output(&String::from_utf8_lossy(&out.stdout));
            }
        }
        (Vec::new(), false)
    }
    #[cfg(not(target_os = "windows"))]
    {
        (Vec::new(), false)
    }
}

// ─── Command Registration Entrypoint ─────────────────────────────────────────

/// Registers all 93 extended infrastructure, workspace/filesystem, watch,
/// search-stream, external-source, ACP lifecycle & catalog, config/diagnostics,
/// app-update, sleep/window, clipboard, debug, HTML preview, character-pack,
/// frontend-workbench, and control-host JSON-RPC commands.
///
/// Note: `initialize_acp_clients`, `get_acp_clients`, `list_acp_clients`, and
/// `get_acp_client_models` override the empty bootstrap placeholders from
/// `extensions.rs` (since `register_infra_ext_commands` runs afterward).
/// `terminal_signal`, `terminal_ack`, `terminal_execute` remain owned by
/// `terminal.rs`.
pub fn register_infra_ext_commands(router: &mut DaemonRouter, store: Arc<InfraExtStore>) {
    register_workspace_fs_ext_commands(router, &store);
    register_watch_search_external_commands(router, &store);
    register_acp_lifecycle_commands(router, &store);
    register_config_system_preview_control_commands(router, &store);
    crate::filesystem::guard_local_workspace_io(router, store.workspace_store.clone(), store.workspace_ext_state_path());

    let store_for_shutdown = Arc::clone(&store);
    router.on_shutdown(move |_events| {
        let store = Arc::clone(&store_for_shutdown);
        async move {
            store.shutdown_all().await;
        }
    });
}

fn register_workspace_fs_ext_commands(router: &mut DaemonRouter, store: &Arc<InfraExtStore>) {
    // 1. get_workspace_icon
    {
        let store = Arc::clone(store);
        router.register("get_workspace_icon", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"])
                    .ok_or_else(|| "Missing 'workspaceId' parameter".to_string())?;
                let snapshot = load_workspace_icon(&store, workspace_id);
                serde_json::to_value(snapshot)
                    .map_err(|e| format!("Failed to serialize workspace icon: {e}"))
            }
        });
    }

    // 2. set_workspace_icon
    {
        let store = Arc::clone(store);
        router.register("set_workspace_icon", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                handle_set_workspace_icon(&store, req, &events)
            }
        });
    }

    // 3. workspace_file_upload
    {
        let store = Arc::clone(store);
        router.register("workspace_file_upload", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                if req.get("transferId").is_some() {
                    use openbitfun_core::service::filesystem::upload::{
                        local_workspace_file_upload, WorkspaceUploadRequest,
                    };
                    let upload: WorkspaceUploadRequest = serde_json::from_value(req.clone())
                        .map_err(|e| format!("Invalid upload request: {e}"))?;
                    let workspace = if let Some(id) = &upload.workspace_id {
                        store.workspace_store.find_workspace_any(id).await
                    } else if let Some(path) = &upload.workspace_path {
                        store.workspace_store.find_workspace_by_path(path).await
                    } else { None }.ok_or("Upload requires a known workspace")?;
                    if workspace.has_remote_identity() {
                        return Err("Remote workspace upload requires a remote provider".into());
                    }
                    let receipt = local_workspace_file_upload(
                        store.upload_scope.clone(), &workspace.id, Path::new(&workspace.root_path), upload,
                    ).await?;
                    return serde_json::to_value(receipt).map_err(|e| e.to_string());
                }
                let action = param_str(req, &["action", "operation"]).unwrap_or("single");
                match action {
                    "begin" => {
                        let workspace_id = param_str(req, &["workspaceId", "workspace_id"]);
                        let workspace_path = param_str(req, &["workspacePath", "workspace_path"]);
                        let rel = param_str(req, &["relativePath", "relative_path", "path"])
                            .ok_or_else(|| "Missing 'relativePath' parameter".to_string())?;
                        let root = store
                            .resolve_workspace_root(workspace_id, workspace_path)
                            .await?;
                        let dest = safe_relative_join(&root, rel)?;
                        let upload_id = format!(
                            "upload-{}-{}",
                            UPLOAD_ID_SEQ.fetch_add(1, Ordering::Relaxed),
                            Uuid::new_v4().simple()
                        );
                        let staging_path = dest.parent().unwrap_or(&root).join(format!(
                            ".flint-upload-{upload_id}.tmp"
                        ));
                        let dest_for_task = dest.clone();
                        let staging_for_task = staging_path.clone();
                        let file = tokio::task::spawn_blocking(move || -> Result<File, String> {
                            if let Some(parent) = dest_for_task.parent() {
                                fs::create_dir_all(parent)
                                    .map_err(|e| format!("Failed to create upload directory: {e}"))?;
                            }
                            File::create(&staging_for_task)
                                .map_err(|e| format!("Failed to create upload staging file: {e}"))
                        })
                        .await
                        .map_err(|e| format!("Upload begin task failed: {e}"))??;
                        let mut guard = store.uploads.lock().await;
                        guard.insert(
                            upload_id.clone(),
                            Arc::new(std::sync::Mutex::new(WorkspaceUploadSink {
                                destination: dest.clone(),
                                staging_path,
                                file: Some(file),
                                bytes_written: 0,
                            })),
                        );
                        Ok(serde_json::json!({
                            "uploadId": upload_id,
                            "status": "in_progress",
                            "bytesWritten": 0,
                            "path": strip_windows_verbatim(dest),
                        }))
                    }
                    "write" => {
                        let upload_id = param_str(req, &["uploadId", "upload_id", "id"])
                            .ok_or_else(|| "Missing 'uploadId' parameter".to_string())?
                            .to_string();
                        let bytes = extract_bytes_param(req)?;
                        let sink_arc = {
                            let guard = store.uploads.lock().await;
                            guard
                                .get(&upload_id)
                                .cloned()
                                .ok_or_else(|| format!("Unknown upload session: '{upload_id}'"))?
                        };
                        let bytes_written = tokio::task::spawn_blocking(move || -> Result<u64, String> {
                            let mut sink = sink_arc
                                .lock()
                                .map_err(|_| "Upload sink lock poisoned".to_string())?;
                            let file = sink
                                .file
                                .as_mut()
                                .ok_or_else(|| "Upload file handle already closed".to_string())?;
                            file.write_all(&bytes)
                                .map_err(|e| format!("Failed to write upload chunk: {e}"))?;
                            sink.bytes_written = sink.bytes_written.saturating_add(bytes.len() as u64);
                            Ok(sink.bytes_written)
                        })
                        .await
                        .map_err(|e| format!("Upload write task failed: {e}"))??;
                        Ok(serde_json::json!({
                            "uploadId": upload_id,
                            "status": "in_progress",
                            "bytesWritten": bytes_written,
                        }))
                    }
                    "finish" => {
                        let upload_id = param_str(req, &["uploadId", "upload_id", "id"])
                            .ok_or_else(|| "Missing 'uploadId' parameter".to_string())?
                            .to_string();
                        let sink_arc = {
                            let mut guard = store.uploads.lock().await;
                            guard
                                .remove(&upload_id)
                                .ok_or_else(|| format!("Unknown upload session: '{upload_id}'"))?
                        };
                        let (bytes_written, dest) = tokio::task::spawn_blocking(move || -> Result<(u64, PathBuf), String> {
                            let mut sink = sink_arc
                                .lock()
                                .map_err(|_| "Upload sink lock poisoned".to_string())?;
                            if let Some(file) = sink.file.take() {
                                file.sync_all()
                                    .map_err(|e| format!("Failed to flush upload file: {e}"))?;
                                drop(file);
                            }
                            fs::rename(&sink.staging_path, &sink.destination).map_err(|e| {
                                let _ = fs::remove_file(&sink.staging_path);
                                format!("Failed to finalize uploaded file: {e}")
                            })?;
                            Ok((sink.bytes_written, sink.destination.clone()))
                        })
                        .await
                        .map_err(|e| format!("Upload finish task failed: {e}"))??;
                        Ok(serde_json::json!({
                            "uploadId": upload_id,
                            "status": "completed",
                            "bytesWritten": bytes_written,
                            "path": strip_windows_verbatim(dest),
                        }))
                    }
                    "cancel" => {
                        let upload_id = param_str(req, &["uploadId", "upload_id", "id"])
                            .ok_or_else(|| "Missing 'uploadId' parameter".to_string())?
                            .to_string();
                        let removed = store.uploads.lock().await.remove(&upload_id);
                        if let Some(sink_arc) = removed {
                            let _ = tokio::task::spawn_blocking(move || {
                                if let Ok(mut sink) = sink_arc.lock() {
                                    drop(sink.file.take());
                                    let _ = fs::remove_file(&sink.staging_path);
                                }
                            })
                            .await;
                        }
                        Ok(serde_json::json!({
                            "uploadId": upload_id,
                            "status": "cancelled",
                        }))
                    }
                    "single" => {
                        let workspace_id = param_str(req, &["workspaceId", "workspace_id"]);
                        let workspace_path = param_str(req, &["workspacePath", "workspace_path"]);
                        let rel = param_str(req, &["relativePath", "relative_path", "path"])
                            .ok_or_else(|| "Missing 'path' or 'relativePath' parameter".to_string())?;
                        let root = store
                            .resolve_workspace_root(workspace_id, workspace_path)
                            .await?;
                        let dest = safe_relative_join(&root, rel)?;
                        let bytes = extract_bytes_param(req)?;
                        let len = bytes.len();
                        let dest_for_task = dest.clone();
                        tokio::task::spawn_blocking(move || -> Result<(), String> {
                            if let Some(parent) = dest_for_task.parent() {
                                fs::create_dir_all(parent)
                                    .map_err(|e| format!("Failed to create directory: {e}"))?;
                            }
                            fs::write(&dest_for_task, &bytes)
                                .map_err(|e| format!("Failed to write uploaded file: {e}"))
                        })
                        .await
                        .map_err(|e| format!("Upload write task failed: {e}"))??;
                        Ok(serde_json::json!({
                            "status": "completed",
                            "bytesWritten": len,
                            "path": strip_windows_verbatim(dest),
                        }))
                    }
                    _ => Err("Unknown upload action or missing transferId".into()),
                }
            }
        });
    }

    // 4. reset_workspace_persona_files
    {
        let store = Arc::clone(store);
        router.register("reset_workspace_persona_files", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"]);
                let workspace_path = param_str(req, &["workspacePath", "workspace_path", "path"]);
                let root = store
                    .resolve_workspace_root_strict(workspace_id, workspace_path)
                    .await?;
                let root_clone = root.clone();
                tokio::task::spawn_blocking(move || reset_persona_files_sync(&root_clone))
                    .await
                    .map_err(|e| format!("Reset persona task failed: {e}"))??;
                if let Some(ws_id) = workspace_id {
                    if let Ok(Some((ws, changed_fields))) = store
                        .workspace_store
                        .sync_identity_from_disk_by_id(ws_id)
                        .await
                    {
                        let changed_refs: Vec<&str> =
                            changed_fields.iter().map(String::as_str).collect();
                        crate::workspace::emit_workspace_identity_changed(
                            &events,
                            &ws,
                            &changed_refs,
                        );
                    }
                }
                events.emit(
                    "workspace://persona-reset",
                    serde_json::json!({
                        "workspaceId": workspace_id,
                        "rootPath": strip_windows_verbatim(root),
                    }),
                );
                Ok(Value::Null)
            }
        });
    }

    // 5. remove_recent_workspace
    {
        let store = Arc::clone(store);
        router.register("remove_recent_workspace", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"])
                    .ok_or_else(|| "Missing 'workspaceId' parameter".to_string())?;
                {
                    let mut guard = store.workspace_ext.lock().await;
                    if !guard.removed_recent_ids.iter().any(|id| id == workspace_id) {
                        guard.removed_recent_ids.push(workspace_id.to_string());
                    }
                    guard.remote_workspaces.remove(workspace_id);
                    let val = serde_json::to_value(&*guard)
                        .map_err(|e| format!("Failed to serialize workspace ext state: {e}"))?;
                    atomic_write_json(&store.workspace_ext_state_path(), &val)?;
                }
                // Best-effort update of workspaces.json recentIds on disk so reloads reflect removal.
                let catalog_path = store.workspace_store.catalog_path().to_path_buf();
                if let Ok(raw) = fs::read_to_string(&catalog_path) {
                    if let Ok(mut doc) = serde_json::from_str::<Value>(&raw) {
                        if let Some(arr) = doc.get_mut("recentIds").and_then(Value::as_array_mut) {
                            arr.retain(|v| v.as_str() != Some(workspace_id));
                            let _ = atomic_write_json(&catalog_path, &doc);
                        }
                    }
                }
                events.emit(
                    WORKSPACE_CATALOG_CHANGED_EVENT,
                    serde_json::json!({ "workspaceId": workspace_id, "reason": "recent_removed" }),
                );
                Ok(Value::Null)
            }
        });
    }

    // 6. open_remote_workspace
    {
        let store = Arc::clone(store);
        router.register("open_remote_workspace", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let remote_path = param_str(req, &["remotePath", "remote_path", "path"])
                    .ok_or_else(|| "Missing 'remotePath' parameter".to_string())?;
                let connection_id = param_str(req, &["connectionId", "connection_id"])
                    .ok_or_else(|| "Missing 'connectionId' parameter".to_string())?;
                let connection_name = param_str(req, &["connectionName", "connection_name"])
                    .unwrap_or(connection_id);
                let ssh_host = param_str(req, &["sshHost", "ssh_host"]);

                let mut guard = store.workspace_ext.lock().await;
                let existing_id = guard
                    .remote_workspaces
                    .iter()
                    .find(|(_, ws)| {
                        ws.get("rootPath").and_then(Value::as_str) == Some(remote_path)
                            && ws.get("connectionId").and_then(Value::as_str) == Some(connection_id)
                    })
                    .map(|(id, _)| id.clone());

                let now = now_iso_utc();
                let ws_id = existing_id
                    .unwrap_or_else(|| format!("remote-ws-{}", Uuid::new_v4().simple()));
                let name = Path::new(remote_path)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(remote_path)
                    .to_string();

                let info = serde_json::json!({
                    "id": ws_id,
                    "name": name,
                    "rootPath": remote_path,
                    "workspaceType": "remoteProject",
                    "workspaceKind": "remote",
                    "isAvailable": true,
                    "assistantId": Value::Null,
                    "languages": [],
                    "openedAt": now,
                    "lastAccessed": now,
                    "description": Value::Null,
                    "tags": ["remote"],
                    "statistics": Value::Null,
                    "identity": Value::Null,
                    "relatedPaths": [],
                    "connectionId": connection_id,
                    "connectionName": connection_name,
                    "sshHost": ssh_host,
                });

                guard.remote_workspaces.insert(ws_id.clone(), info.clone());
                let state_val = serde_json::to_value(&*guard)
                    .map_err(|e| format!("Failed to serialize remote workspace state: {e}"))?;
                atomic_write_json(&store.workspace_ext_state_path(), &state_val)?;
                drop(guard);

                events.emit(
                    WORKSPACE_CATALOG_CHANGED_EVENT,
                    serde_json::json!({ "workspaceId": ws_id, "reason": "remote_opened" }),
                );
                Ok(info)
            }
        });
    }

    // 7. get_primary_assistant_workspace
    {
        let store = Arc::clone(store);
        router.register("get_primary_assistant_workspace", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let assistants = store.workspace_store.get_assistant_workspaces().await;
                let preferred_id = store
                    .workspace_ext
                    .lock()
                    .await
                    .primary_assistant_workspace_id
                    .clone();
                let selected = preferred_id
                    .as_deref()
                    .and_then(|pid| assistants.iter().find(|w| w.id == pid))
                    .or_else(|| assistants.first())
                    .cloned();
                serde_json::to_value(selected)
                    .map_err(|e| format!("Failed to serialize primary assistant workspace: {e}"))
            }
        });
    }

    // 8. set_primary_assistant_workspace
    {
        let store = Arc::clone(store);
        router.register("set_primary_assistant_workspace", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"])
                    .ok_or_else(|| "Missing 'workspaceId' parameter".to_string())?;
                let assistants = store.workspace_store.get_assistant_workspaces().await;
                let found = assistants
                    .into_iter()
                    .find(|w| w.id == workspace_id)
                    .ok_or_else(|| format!("Assistant workspace not found: '{workspace_id}'"))?;
                {
                    let mut guard = store.workspace_ext.lock().await;
                    guard.primary_assistant_workspace_id = Some(found.id.clone());
                    let state_val = serde_json::to_value(&*guard)
                        .map_err(|e| format!("Failed to serialize workspace ext state: {e}"))?;
                    atomic_write_json(&store.workspace_ext_state_path(), &state_val)?;
                }
                events.emit(
                    WORKSPACE_CATALOG_CHANGED_EVENT,
                    serde_json::json!({
                        "workspaceId": found.id,
                        "reason": "primary_assistant_changed",
                    }),
                );
                serde_json::to_value(found)
                    .map_err(|e| format!("Failed to serialize assistant workspace: {e}"))
            }
        });
    }

    // 9. reset_assistant_workspace
    {
        let store = Arc::clone(store);
        router.register("reset_assistant_workspace", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"])
                    .ok_or_else(|| "Missing 'workspaceId' parameter".to_string())?;
                let assistants = store.workspace_store.get_assistant_workspaces().await;
                let mut target = assistants
                    .into_iter()
                    .find(|w| w.id == workspace_id)
                    .ok_or_else(|| format!("Assistant workspace not found: '{workspace_id}'"))?;
                let root = PathBuf::from(&target.root_path);
                tokio::task::spawn_blocking(move || reset_persona_files_sync(&root))
                    .await
                    .map_err(|e| format!("Reset assistant workspace task failed: {e}"))??;
                if let Ok(Some((ws, changed_fields))) = store
                    .workspace_store
                    .sync_identity_from_disk_by_id(&target.id)
                    .await
                {
                    let changed_refs: Vec<&str> =
                        changed_fields.iter().map(String::as_str).collect();
                    crate::workspace::emit_workspace_identity_changed(
                        &events,
                        &ws,
                        &changed_refs,
                    );
                    target = ws;
                }
                target.last_accessed = now_iso_utc();
                events.emit(
                    WORKSPACE_CATALOG_CHANGED_EVENT,
                    serde_json::json!({
                        "workspaceId": target.id,
                        "reason": "assistant_reset",
                    }),
                );
                serde_json::to_value(target)
                    .map_err(|e| format!("Failed to serialize assistant workspace: {e}"))
            }
        });
    }

    // 10. reorder_opened_workspaces
    {
        let store = Arc::clone(store);
        router.register("reorder_opened_workspaces", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let workspace_ids = param_string_vec(req, &["workspaceIds", "workspace_ids"])
                    .ok_or_else(|| "Missing 'workspaceIds' array parameter".to_string())?;
                {
                    let mut guard = store.workspace_ext.lock().await;
                    guard.opened_order = workspace_ids.clone();
                    let state_val = serde_json::to_value(&*guard)
                        .map_err(|e| format!("Failed to serialize workspace order: {e}"))?;
                    atomic_write_json(&store.workspace_ext_state_path(), &state_val)?;
                }
                let catalog_path = store.workspace_store.catalog_path().to_path_buf();
                if let Ok(raw) = fs::read_to_string(&catalog_path) {
                    if let Ok(mut doc) = serde_json::from_str::<Value>(&raw) {
                        if let Some(existing) = doc.get("openedIds").and_then(Value::as_array) {
                            let existing_set: HashSet<String> = existing
                                .iter()
                                .filter_map(Value::as_str)
                                .map(str::to_string)
                                .collect();
                            let mut reordered: Vec<Value> = workspace_ids
                                .iter()
                                .filter(|id| existing_set.contains(*id))
                                .map(|id| Value::String(id.clone()))
                                .collect();
                            for item in existing {
                                if let Some(s) = item.as_str() {
                                    if !workspace_ids.iter().any(|id| id == s) {
                                        reordered.push(Value::String(s.to_string()));
                                    }
                                }
                            }
                            doc["openedIds"] = Value::Array(reordered);
                            let _ = atomic_write_json(&catalog_path, &doc);
                        }
                    }
                }
                events.emit(
                    WORKSPACE_CATALOG_CHANGED_EVENT,
                    serde_json::json!({ "reason": "reordered", "workspaceIds": workspace_ids }),
                );
                Ok(Value::Null)
            }
        });
    }

    // 11. scan_workspace_info
    {
        let store = Arc::clone(store);
        router.register("scan_workspace_info", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"]);
                let workspace_path = param_str(req, &["workspacePath", "workspace_path", "path"]);
                let root = store
                    .resolve_workspace_root_strict(workspace_id, workspace_path)
                    .await?;
                let root_for_scan = root.clone();
                let (languages, statistics) = tokio::task::spawn_blocking(move || {
                    scan_workspace_statistics_sync(&root_for_scan)
                })
                .await
                .map_err(|e| format!("Workspace scan task failed: {e}"))??;

                let existing: Option<WorkspaceInfoDto> = if let Some(ws_id) = workspace_id {
                    store
                        .workspace_store
                        .get_opened()
                        .await
                        .into_iter()
                        .chain(store.workspace_store.get_recent().await)
                        .find(|w| w.id == ws_id)
                } else {
                    let target_key = normalize_path_key(&strip_windows_verbatim(root.clone()));
                    store
                        .workspace_store
                        .get_opened()
                        .await
                        .into_iter()
                        .find(|w| normalize_path_key(&w.root_path) == target_key)
                };

                let now = now_iso_utc();
                let mut info = existing.unwrap_or_else(|| {
                    let display = strip_windows_verbatim(root.clone());
                    let name = root
                        .file_name()
                        .and_then(|n| n.to_str())
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&display)
                        .to_string();
                    WorkspaceInfoDto {
                        id: workspace_id
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("ws-scan-{}", Uuid::new_v4().simple())),
                        name,
                        root_path: display,
                        workspace_type: "singleProject".to_string(),
                        workspace_kind: "normal".to_string(),
                        is_available: true,
                        assistant_id: None,
                        languages: Vec::new(),
                        opened_at: now.clone(),
                        last_accessed: now.clone(),
                        description: None,
                        tags: Vec::new(),
                        statistics: None,
                        identity: None,
                        related_paths: Vec::new(),
                        ..WorkspaceInfoDto::default()
                    }
                });
                info.languages = languages;
                info.statistics = Some(statistics);
                info.last_accessed = now;

                serde_json::to_value(info)
                    .map_err(|e| format!("Failed to serialize scanned workspace info: {e}"))
            }
        });
    }

    // 12. get_file_editor_sync_hash
    {
        let store = Arc::clone(store);
        router.register("get_file_editor_sync_hash", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let raw_path = param_str(req, &["path", "filePath", "file_path"])
                    .ok_or_else(|| "Missing 'path' parameter".to_string())?
                    .to_string();
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"]);
                let workspace_path = param_str(req, &["workspacePath", "workspace_path"]);
                let resolved = store
                    .resolve_operand_path(&raw_path, workspace_id, workspace_path)
                    .await?;
                let hash = tokio::task::spawn_blocking(move || {
                    let bytes = fs::read(&resolved).map_err(|e| {
                        format!("Failed to read file '{}': {e}", resolved.display())
                    })?;
                    Ok::<String, String>(editor_sync_sha256_hex(&bytes))
                })
                .await
                .map_err(|e| format!("Editor sync hash task failed: {e}"))??;

                Ok(serde_json::json!({
                    "path": raw_path,
                    "hash": hash,
                }))
            }
        });
    }

    // 13. reveal_in_explorer
    {
        let store = Arc::clone(store);
        router.register("reveal_in_explorer", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let raw_path = param_str(req, &["path", "filePath", "file_path"])
                    .ok_or_else(|| "Missing 'path' parameter".to_string())?;
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"]);
                let workspace_path = param_str(req, &["workspacePath", "workspace_path"]);
                let resolved = store
                    .resolve_operand_path(raw_path, workspace_id, workspace_path)
                    .await?;
                tokio::task::spawn_blocking(move || reveal_in_explorer_sync(&resolved))
                    .await
                    .map_err(|e| format!("Reveal in explorer task failed: {e}"))??;
                Ok(Value::Null)
            }
        });
    }

    // 14. explorer_get_children_paginated
    {
        let store = Arc::clone(store);
        router.register("explorer_get_children_paginated", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let raw_path = param_str(req, &["path"])
                    .ok_or_else(|| "Missing 'path' parameter".to_string())?;
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"]);
                let workspace_path = param_str(req, &["workspacePath", "workspace_path"]);
                let offset = param_u64(req, &["offset"]).unwrap_or(0) as usize;
                let limit = param_u64(req, &["limit"]).unwrap_or(100) as usize;
                let resolved = store
                    .resolve_operand_path(raw_path, workspace_id, workspace_path)
                    .await?;
                let nodes =
                    tokio::task::spawn_blocking(move || read_explorer_children_sync(&resolved))
                        .await
                        .map_err(|e| format!("Paginated directory read failed: {e}"))??;
                let total = nodes.len();
                let has_more = total > offset.saturating_add(limit);
                let children: Vec<ExplorerNodeDto> =
                    nodes.into_iter().skip(offset).take(limit).collect();
                Ok(serde_json::json!({
                    "children": children,
                    "total": total,
                    "hasMore": has_more,
                    "offset": offset,
                    "limit": limit,
                }))
            }
        });
    }

    // 15. list_directory_files
    {
        let store = Arc::clone(store);
        router.register("list_directory_files", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let raw_path = param_str(req, &["path"])
                    .ok_or_else(|| "Missing 'path' parameter".to_string())?;
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"]);
                let workspace_path = param_str(req, &["workspacePath", "workspace_path"]);
                let extensions = param_string_vec(req, &["extensions"]);
                let resolved = store
                    .resolve_operand_path(raw_path, workspace_id, workspace_path)
                    .await?;
                let files = tokio::task::spawn_blocking(move || {
                    list_directory_files_sync(&resolved, extensions.as_deref())
                })
                .await
                .map_err(|e| format!("List directory files task failed: {e}"))??;
                serde_json::to_value(files)
                    .map_err(|e| format!("Failed to serialize file list: {e}"))
            }
        });
    }

    // 16. compress_path
    {
        let store = Arc::clone(store);
        router.register("compress_path", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let raw_path = param_str(req, &["path"])
                    .ok_or_else(|| "Missing 'path' parameter".to_string())?;
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"]);
                let workspace_path = param_str(req, &["workspacePath", "workspace_path"]);
                let resolved = store
                    .resolve_operand_path(raw_path, workspace_id, workspace_path)
                    .await?;
                let archive = tokio::task::spawn_blocking(move || compress_path_sync(&resolved))
                    .await
                    .map_err(|e| format!("Compress task failed: {e}"))??;
                Ok(Value::String(archive))
            }
        });
    }

    // 17. decompress_path
    {
        let store = Arc::clone(store);
        router.register("decompress_path", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let raw_path = param_str(req, &["path"])
                    .ok_or_else(|| "Missing 'path' parameter".to_string())?;
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"]);
                let workspace_path = param_str(req, &["workspacePath", "workspace_path"]);
                let resolved = store
                    .resolve_operand_path(raw_path, workspace_id, workspace_path)
                    .await?;
                let folder = tokio::task::spawn_blocking(move || decompress_path_sync(&resolved))
                    .await
                    .map_err(|e| format!("Decompress task failed: {e}"))??;
                Ok(Value::String(folder))
            }
        });
    }

    // 18. local_file_download
    {
        let store = Arc::clone(store);
        router.register("local_file_download", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let action = param_str(req, &["action"])
                    .ok_or_else(|| "Missing 'action' parameter".to_string())?;
                match action {
                    "begin" => {
                        let dest_str = param_str(req, &["destination"])
                            .ok_or_else(|| "Missing 'destination' parameter".to_string())?;
                        let destination = PathBuf::from(dest_str);
                        if !destination.is_absolute() {
                            return Err("Download destination must be an absolute path".to_string());
                        }
                        let parent = destination
                            .parent()
                            .ok_or_else(|| "Missing destination parent directory".to_string())?
                            .to_path_buf();
                        let id = DOWNLOAD_ID_SEQ.fetch_add(1, Ordering::Relaxed);
                        let staging_path = parent.join(format!(
                            ".flint-download-{}-{id}.tmp",
                            std::process::id()
                        ));
                        let staging_for_task = staging_path.clone();
                        let file = tokio::task::spawn_blocking(move || -> Result<File, String> {
                            fs::create_dir_all(&parent).map_err(|e| {
                                format!("Failed to prepare destination directory: {e}")
                            })?;
                            File::create(&staging_for_task)
                                .map_err(|e| format!("Failed to create download staging file: {e}"))
                        })
                        .await
                        .map_err(|e| format!("Download begin task failed: {e}"))??;
                        store.downloads.lock().await.insert(
                            id,
                            Arc::new(std::sync::Mutex::new(LocalDownloadSink {
                                staging_path,
                                destination,
                                file: Some(file),
                                offset: 0,
                            })),
                        );
                        Ok(serde_json::json!({ "id": id }))
                    }
                    "write" => {
                        let id = param_u64(req, &["id"])
                            .and_then(|v| u32::try_from(v).ok())
                            .ok_or_else(|| "Missing 'id' parameter".to_string())?;
                        let offset = param_u64(req, &["offset"]).unwrap_or(0);
                        let bytes = extract_bytes_param(req)?;
                        let sink_arc = store
                            .downloads
                            .lock()
                            .await
                            .get(&id)
                            .cloned()
                            .ok_or_else(|| "Download already closed or not found".to_string())?;
                        tokio::task::spawn_blocking(move || -> Result<(), String> {
                            let mut sink = sink_arc
                                .lock()
                                .map_err(|_| "Download sink lock poisoned".to_string())?;
                            if sink.offset != offset {
                                return Err("Download offset mismatch".to_string());
                            }
                            let file = sink
                                .file
                                .as_mut()
                                .ok_or_else(|| "Download file handle already closed".to_string())?;
                            file.write_all(&bytes)
                                .map_err(|e| format!("Failed to write download chunk: {e}"))?;
                            sink.offset = sink.offset.saturating_add(bytes.len() as u64);
                            Ok(())
                        })
                        .await
                        .map_err(|e| format!("Download write task failed: {e}"))??;
                        Ok(serde_json::json!({ "id": id }))
                    }
                    "finish" => {
                        let id = param_u64(req, &["id"])
                            .and_then(|v| u32::try_from(v).ok())
                            .ok_or_else(|| "Missing 'id' parameter".to_string())?;
                        let expected_size = param_u64(req, &["size"])
                            .ok_or_else(|| "Missing 'size' parameter".to_string())?;
                        let sink_arc = store
                            .downloads
                            .lock()
                            .await
                            .remove(&id)
                            .ok_or_else(|| "Download already closed or not found".to_string())?;
                        tokio::task::spawn_blocking(move || -> Result<(), String> {
                            let mut sink = sink_arc
                                .lock()
                                .map_err(|_| "Download sink lock poisoned".to_string())?;
                            if sink.offset != expected_size {
                                drop(sink.file.take());
                                let _ = fs::remove_file(&sink.staging_path);
                                return Err("Incomplete download".to_string());
                            }
                            if let Some(file) = sink.file.take() {
                                file.sync_all()
                                    .map_err(|e| format!("Failed to sync download file: {e}"))?;
                                drop(file);
                            }
                            fs::rename(&sink.staging_path, &sink.destination).map_err(|e| {
                                let _ = fs::remove_file(&sink.staging_path);
                                format!("Failed to persist downloaded file: {e}")
                            })?;
                            Ok(())
                        })
                        .await
                        .map_err(|e| format!("Download finish task failed: {e}"))??;
                        Ok(serde_json::json!({ "id": id }))
                    }
                    "cancel" => {
                        let id = param_u64(req, &["id"])
                            .and_then(|v| u32::try_from(v).ok())
                            .ok_or_else(|| "Missing 'id' parameter".to_string())?;
                        if let Some(sink_arc) = store.downloads.lock().await.remove(&id) {
                            let _ = tokio::task::spawn_blocking(move || {
                                if let Ok(mut sink) = sink_arc.lock() {
                                    drop(sink.file.take());
                                    let _ = fs::remove_file(&sink.staging_path);
                                }
                            })
                            .await;
                        }
                        Ok(serde_json::json!({ "id": id }))
                    }
                    other => Err(format!("Unsupported local_file_download action: '{other}'")),
                }
            }
        });
    }

    // 19. upload_image_contexts
    {
        let store = Arc::clone(store);
        router.register("upload_image_contexts", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let images = req
                    .get("images")
                    .and_then(Value::as_array)
                    .ok_or_else(|| "Missing 'images' array parameter".to_string())?
                    .clone();
                let attach_dir = store.base_dir.join("temp").join("attachments").join("images");

                // Perform base64 decoding & disk writes off the async executor without holding locks.
                let prepared = tokio::task::spawn_blocking(move || -> Result<Vec<(String, Value, Option<String>)>, String> {
                    let mut out = Vec::with_capacity(images.len());
                    for img in &images {
                        let id = param_str(img, &["id"])
                            .unwrap_or("image")
                            .to_string();
                        let existing_path = param_str(img, &["image_path", "imagePath"])
                            .map(str::to_string);
                        let final_path = if existing_path.is_some() {
                            existing_path
                        } else if let Some(data_url) = param_str(img, &["data_url", "dataUrl"]) {
                            let (bytes, decoded_mime) = decode_image_data_url(data_url)?;
                            let fallback_mime = param_str(img, &["mime_type", "mimeType"]);
                            let image_name =
                                param_str(img, &["image_name", "imageName"]).unwrap_or("image.png");
                            let ext = image_ext_from_mime_or_name(
                                decoded_mime.as_deref().or(fallback_mime),
                                image_name,
                            );
                            fs::create_dir_all(&attach_dir)
                                .map_err(|e| format!("Failed to create image attachment dir: {e}"))?;
                            let file_path = attach_dir.join(format!(
                                "{}-{}.{ext}",
                                sanitize_id(&id),
                                Uuid::new_v4().simple()
                            ));
                            fs::write(&file_path, &bytes)
                                .map_err(|e| format!("Failed to write image attachment: {e}"))?;
                            Some(strip_windows_verbatim(file_path))
                        } else {
                            None
                        };

                        // Strip raw base64 data URLs before caching metadata in RAM.
                        let mut record = img.clone();
                        if let Some(obj) = record.as_object_mut() {
                            obj.remove("data_url");
                            obj.remove("dataUrl");
                            obj.insert(
                                "image_path".to_string(),
                                final_path
                                    .as_ref()
                                    .map(|p| Value::String(p.clone()))
                                    .unwrap_or(Value::Null),
                            );
                        }
                        out.push((id, record, final_path));
                    }
                    Ok(out)
                })
                .await
                .map_err(|e| format!("Upload image contexts task failed: {e}"))??;

                let mut responses = Vec::with_capacity(prepared.len());
                let mut stored_guard = store.uploaded_images.lock().await;
                for (id, record, final_path) in prepared {
                    stored_guard.insert(id.clone(), record);
                    responses.push(serde_json::json!({
                        "id": id,
                        "image_path": final_path,
                    }));
                }

                Ok(Value::Array(responses))
            }
        });
    }

    // 20. resolve_browser_dropped_file_paths
    {
        let store = Arc::clone(store);
        router.register("resolve_browser_dropped_file_paths", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let token = param_str(req, &["token"])
                    .ok_or_else(|| "Invalid browser drop token".to_string())?;
                if token.len() > 128
                    || !token
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                {
                    return Err("Invalid browser drop token".to_string());
                }
                let file_count = param_u64(req, &["fileCount", "file_count"])
                    .and_then(|v| usize::try_from(v).ok())
                    .unwrap_or(0);
                if file_count == 0 || file_count > MAX_BROWSER_DROP_FILES {
                    return Err(format!(
                        "Browser drop file count must be between 1 and {MAX_BROWSER_DROP_FILES}"
                    ));
                }
                let paths = store
                    .dropped_files
                    .lock()
                    .await
                    .remove(token)
                    .unwrap_or_default();
                serde_json::to_value(paths)
                    .map_err(|e| format!("Failed to serialize dropped file paths: {e}"))
            }
        });
    }

    // 21. set_file_drop_preview_target
    {
        let store = Arc::clone(store);
        router.register("set_file_drop_preview_target", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let target_id = param_str(req, &["targetId", "target_id"])
                    .ok_or_else(|| "Invalid file preview target id".to_string())?;
                if target_id.len() > 128 {
                    return Err("Invalid file preview target id".to_string());
                }
                let bounds = req.get("bounds").filter(|v| !v.is_null()).cloned();
                if let Some(ref b) = bounds {
                    let x = b.get("x").and_then(Value::as_f64).unwrap_or(f64::NAN);
                    let y = b.get("y").and_then(Value::as_f64).unwrap_or(f64::NAN);
                    let w = b.get("width").and_then(Value::as_f64).unwrap_or(f64::NAN);
                    let h = b.get("height").and_then(Value::as_f64).unwrap_or(f64::NAN);
                    let s = b.get("scale").and_then(Value::as_f64).unwrap_or(f64::NAN);
                    if ![x, y, w, h, s].iter().all(|v| v.is_finite())
                        || w <= 0.0
                        || h <= 0.0
                        || s <= 0.0
                        || s > 10.0
                    {
                        return Err("Invalid file preview target bounds".to_string());
                    }
                }
                let payload = serde_json::json!({
                    "targetId": target_id,
                    "bounds": bounds,
                });
                *store.drop_preview_target.lock().await = bounds.map(|_| payload.clone());
                events.emit("flint://file-drop-preview-target", payload.clone());
                events.emit("openbitfun://file-drop-preview", payload);
                Ok(Value::Null)
            }
        });
    }

    // 22. compile_workspace_latex
    {
        let store = Arc::clone(store);
        router.register("compile_workspace_latex", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let file_path = param_str(req, &["filePath", "file_path", "path"])
                    .ok_or_else(|| "Missing 'filePath' parameter".to_string())?;
                let engine = param_str(req, &["engine"])
                    .unwrap_or("pdflatex")
                    .to_string();
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"]);
                let workspace_path = param_str(req, &["workspacePath", "workspace_path"]);
                let resolved = store
                    .resolve_operand_path(file_path, workspace_id, workspace_path)
                    .await?;
                tokio::task::spawn_blocking(move || compile_latex_sync(&resolved, &engine))
                    .await
                    .map_err(|e| format!("LaTeX compilation task failed: {e}"))?
            }
        });
    }
}

fn extract_bytes_param(req: &Value) -> Result<Vec<u8>, String> {
    if let Some(arr) = req.get("bytes").and_then(Value::as_array) {
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let n = item
                .as_u64()
                .and_then(|v| u8::try_from(v).ok())
                .ok_or_else(|| "All elements of 'bytes' must be integers 0..=255".to_string())?;
            out.push(n);
        }
        return Ok(out);
    }
    if let Some(b64) = param_str(req, &["contentBase64", "content_base64", "base64"]) {
        return base64_decode(b64);
    }
    if let Some(text) = req.get("content").and_then(Value::as_str) {
        return Ok(text.as_bytes().to_vec());
    }
    Err("Missing 'bytes', 'contentBase64', or 'content' parameter".to_string())
}

fn register_watch_search_external_commands(router: &mut DaemonRouter, store: &Arc<InfraExtStore>) {
    // 23. start_file_watch
    {
        let store = Arc::clone(store);
        router.register("start_file_watch", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let raw_path = param_str(req, &["path"])
                    .ok_or_else(|| "Missing 'path' parameter".to_string())?;
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"]).map(str::to_string);
                let workspace_path = param_str(req, &["workspacePath", "workspace_path"]);
                let recursive = param_bool(req, &["recursive"]).unwrap_or(true);
                let resolved = store
                    .resolve_operand_path(raw_path, workspace_id.as_deref(), workspace_path)
                    .await?;
                if !resolved.exists() {
                    return Err(format!(
                        "Cannot watch non-existent path: '{}'",
                        resolved.display()
                    ));
                }
                let backend_root = fs::canonicalize(&resolved).unwrap_or_else(|_| resolved.clone());
                let display = strip_windows_verbatim(resolved);
                let key = normalize_path_key(&display);

                let need_full_start = {
                    let mut guard = store.file_watch.lock().await;
                    let watch_path = PathBuf::from(&display);
                    let effective_recursive = guard
                        .watches
                        .get(&key)
                        .map(|existing| existing.recursive || recursive)
                        .unwrap_or(recursive);
                    guard.watches.insert(
                        key,
                        FileWatchEntry {
                            path: display,
                            recursive: effective_recursive,
                            backend_root,
                        },
                    );
                    let watch_outcome = if let Some(watcher) = guard.watcher.as_mut() {
                        let mode = if effective_recursive {
                            RecursiveMode::Recursive
                        } else {
                            RecursiveMode::NonRecursive
                        };
                        let _ = watcher.unwatch(&watch_path);
                        Some(watcher.watch(&watch_path, mode))
                    } else {
                        None
                    };
                    match watch_outcome {
                        Some(Err(err)) => {
                            let detail = err.to_string();
                            guard.healthy = false;
                            guard.failure = Some(serde_json::json!({
                                "code": "backend_unavailable",
                                "detail": detail,
                                "path": watch_path.to_string_lossy(),
                            }));
                            let status = guard.status_value();
                            drop(guard);
                            events.emit(FILE_WATCH_STATUS_CHANGED_EVENT, status);
                            return Err(format!("Failed to watch path '{}': {detail}", watch_path.display()));
                        }
                        Some(Ok(())) => {
                            guard.healthy = true;
                            guard.failure = None;
                            false
                        }
                        None => true,
                    }
                };

                if need_full_start {
                    if let Err(err) = ensure_file_watcher_running(&store, &events).await {
                        let status = store.file_watch.lock().await.status_value();
                        events.emit(FILE_WATCH_STATUS_CHANGED_EVENT, status);
                        return Err(err);
                    }
                }

                let status = store.file_watch.lock().await.status_value();
                events.emit(FILE_WATCH_STATUS_CHANGED_EVENT, status);
                Ok(Value::Null)
            }
        });
    }

    // 24. stop_file_watch
    {
        let store = Arc::clone(store);
        router.register("stop_file_watch", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let raw_path = param_str(req, &["path"])
                    .ok_or_else(|| "Missing 'path' parameter".to_string())?;
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"]);
                let workspace_path = param_str(req, &["workspacePath", "workspace_path"]);
                let resolved = store
                    .resolve_operand_path(raw_path, workspace_id, workspace_path)
                    .await?;
                let key = normalize_path_key(&strip_windows_verbatim(resolved));
                let raw_key = normalize_path_key(raw_path);
                let status = {
                    let mut guard = store.file_watch.lock().await;
                    let removed_a = guard.watches.remove(&key);
                    let removed_b = guard.watches.remove(&raw_key);
                    if guard.watches.is_empty() {
                        guard.shutdown_watcher();
                        guard.healthy = true;
                        guard.failure = None;
                    } else if let Some(watcher) = guard.watcher.as_mut() {
                        for entry in [removed_a, removed_b].into_iter().flatten() {
                            let _ = watcher.unwatch(Path::new(&entry.path));
                        }
                    }
                    guard.status_value()
                };
                events.emit(FILE_WATCH_STATUS_CHANGED_EVENT, status);
                Ok(Value::Null)
            }
        });
    }

    // 25. get_watched_paths
    {
        let store = Arc::clone(store);
        router.register("get_watched_paths", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let guard = store.file_watch.lock().await;
                let mut paths: Vec<String> = guard
                    .watches
                    .values()
                    .map(|e| e.path.clone())
                    .collect();
                paths.sort();
                serde_json::to_value(paths)
                    .map_err(|e| format!("Failed to serialize watched paths: {e}"))
            }
        });
    }

    // 26. get_file_watch_status
    {
        let store = Arc::clone(store);
        router.register("get_file_watch_status", move |_params, _events| {
            let store = Arc::clone(&store);
            async move { Ok(store.file_watch.lock().await.status_value()) }
        });
    }

    // 27. retry_file_watch
    {
        let store = Arc::clone(store);
        router.register("retry_file_watch", move |_params, events| {
            let store = Arc::clone(&store);
            async move {
                {
                    let mut guard = store.file_watch.lock().await;
                    guard.watches.retain(|_, entry| Path::new(&entry.path).exists());
                    guard.shutdown_watcher();
                    guard.healthy = true;
                    guard.failure = None;
                }
                let res = ensure_file_watcher_running(&store, &events).await;
                let status = store.file_watch.lock().await.status_value();
                events.emit(FILE_WATCH_STATUS_CHANGED_EVENT, status);
                res?;
                Ok(Value::Null)
            }
        });
    }

    // 28. search_get_repo_status (backed by real flashgrep / WorkspaceSearchService)
    {
        let store = Arc::clone(store);
        router.register("search_get_repo_status", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"]);
                let root_path = param_str(req, &["rootPath", "root_path", "workspacePath", "path"]);
                if store.is_remote_workspace_id(workspace_id).await {
                    return Err(crate::search_bridge::REMOTE_WORKSPACE_UNSUPPORTED_MESSAGE.to_string());
                }
                let resolved = store
                    .resolve_workspace_root(workspace_id, root_path)
                    .await?;
                store
                    .search_index
                    .get_repo_status(&store.config_store, &resolved)
                    .await
            }
        });
    }

    // 29. search_build_index & 30. search_rebuild_index (backed by real flashgrep / WorkspaceSearchService)
    {
        let store = Arc::clone(store);
        router.register("search_build_index", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"]);
                let root_path = param_str(req, &["rootPath", "root_path", "workspacePath", "path"]);
                if store.is_remote_workspace_id(workspace_id).await {
                    return Err(crate::search_bridge::REMOTE_WORKSPACE_UNSUPPORTED_MESSAGE.to_string());
                }
                let resolved = store
                    .resolve_workspace_root(workspace_id, root_path)
                    .await?;
                store
                    .search_index
                    .build_index(&store.config_store, &resolved)
                    .await
            }
        });
    }
    {
        let store = Arc::clone(store);
        router.register("search_rebuild_index", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"]);
                let root_path = param_str(req, &["rootPath", "root_path", "workspacePath", "path"]);
                if store.is_remote_workspace_id(workspace_id).await {
                    return Err(crate::search_bridge::REMOTE_WORKSPACE_UNSUPPORTED_MESSAGE.to_string());
                }
                let resolved = store
                    .resolve_workspace_root(workspace_id, root_path)
                    .await?;
                store
                    .search_index
                    .rebuild_index(&store.config_store, &resolved)
                    .await
            }
        });
    }

    // 31. start_search_filenames_stream
    {
        let store = Arc::clone(store);
        router.register("start_search_filenames_stream", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let pattern = param_str(req, &["pattern"])
                    .ok_or_else(|| "Missing 'pattern' parameter".to_string())?
                    .to_string();
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"]);
                let root_path = param_str(req, &["rootPath", "root_path", "workspacePath", "path"]);
                let resolved = store
                    .resolve_workspace_root(workspace_id, root_path)
                    .await?;
                let search_id = param_str(req, &["searchId", "search_id"])
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("filenames-stream-{}", Uuid::new_v4().simple()));
                let case_sensitive = param_bool(req, &["caseSensitive", "case_sensitive"]).unwrap_or(false);
                let use_regex = param_bool(req, &["useRegex", "use_regex"]).unwrap_or(false);
                let whole_word = param_bool(req, &["wholeWord", "whole_word"]).unwrap_or(false);
                let include_directories =
                    param_bool(req, &["includeDirectories", "include_directories"]).unwrap_or(true);
                let limit = param_u64(req, &["maxResults", "max_results"])
                    .map(|v| (v as usize).clamp(1, HARD_MAX_SEARCH_LIMIT))
                    .unwrap_or(DEFAULT_FILENAME_SEARCH_LIMIT);

                let cancel_flag = Arc::new(AtomicBool::new(false));
                store
                    .active_searches
                    .lock()
                    .await
                    .insert(search_id.clone(), Arc::clone(&cancel_flag));

                let task_store = Arc::clone(&store);
                let task_search_id = search_id.clone();
                let task_cancel = Arc::clone(&cancel_flag);
                tokio::spawn(async move {
                    let result = tokio::task::spawn_blocking(move || {
                        run_filename_search_stream_sync(
                            &resolved,
                            &pattern,
                            case_sensitive,
                            use_regex,
                            whole_word,
                            include_directories,
                            limit,
                            Some(task_cancel.as_ref()),
                        )
                    })
                    .await;

                    task_store
                        .active_searches
                        .lock()
                        .await
                        .remove(&task_search_id);

                    let was_cancelled = cancel_flag.load(Ordering::Relaxed);
                    match result {
                        Ok(Ok((groups, truncated))) => {
                            if was_cancelled {
                                events.emit(
                                    FILE_SEARCH_COMPLETE_EVENT,
                                    serde_json::json!({
                                        "searchId": task_search_id,
                                        "searchKind": "filenames",
                                        "limit": limit,
                                        "truncated": false,
                                        "cancelled": true,
                                        "totalResults": 0,
                                    }),
                                );
                            } else {
                                let total = groups.len();
                                if !groups.is_empty() {
                                    events.emit(
                                        FILE_SEARCH_PROGRESS_EVENT,
                                        serde_json::json!({
                                            "searchId": task_search_id,
                                            "searchKind": "filenames",
                                            "results": groups,
                                        }),
                                    );
                                }
                                events.emit(
                                    FILE_SEARCH_COMPLETE_EVENT,
                                    serde_json::json!({
                                        "searchId": task_search_id,
                                        "searchKind": "filenames",
                                        "limit": limit,
                                        "truncated": truncated,
                                        "totalResults": total,
                                    }),
                                );
                            }
                        }
                        Ok(Err(error)) => {
                            events.emit(
                                FILE_SEARCH_ERROR_EVENT,
                                serde_json::json!({
                                    "searchId": task_search_id,
                                    "searchKind": "filenames",
                                    "error": error,
                                }),
                            );
                        }
                        Err(join_err) => {
                            events.emit(
                                FILE_SEARCH_ERROR_EVENT,
                                serde_json::json!({
                                    "searchId": task_search_id,
                                    "searchKind": "filenames",
                                    "error": format!("Search task panicked: {join_err}"),
                                }),
                            );
                        }
                    }
                });

                Ok(serde_json::json!({
                    "searchId": search_id,
                    "limit": limit,
                }))
            }
        });
    }

    // 32. start_search_file_contents_stream
    {
        let store = Arc::clone(store);
        router.register("start_search_file_contents_stream", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let pattern = param_str(req, &["pattern"])
                    .ok_or_else(|| "Missing 'pattern' parameter".to_string())?
                    .to_string();
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"]);
                let root_path = param_str(req, &["rootPath", "root_path", "workspacePath", "path"]);
                let resolved = store
                    .resolve_workspace_root(workspace_id, root_path)
                    .await?;
                let search_id = param_str(req, &["searchId", "search_id"])
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("content-stream-{}", Uuid::new_v4().simple()));
                let case_sensitive = param_bool(req, &["caseSensitive", "case_sensitive"]).unwrap_or(false);
                let use_regex = param_bool(req, &["useRegex", "use_regex"]).unwrap_or(false);
                let whole_word = param_bool(req, &["wholeWord", "whole_word"]).unwrap_or(false);
                let limit = param_u64(req, &["maxResults", "max_results"])
                    .map(|v| (v as usize).clamp(1, HARD_MAX_SEARCH_LIMIT))
                    .unwrap_or(DEFAULT_CONTENT_SEARCH_LIMIT);

                let cancel_flag = Arc::new(AtomicBool::new(false));
                store
                    .active_searches
                    .lock()
                    .await
                    .insert(search_id.clone(), Arc::clone(&cancel_flag));

                let task_store = Arc::clone(&store);
                let task_search_id = search_id.clone();
                let task_cancel = Arc::clone(&cancel_flag);
                tokio::spawn(async move {
                    let result = tokio::task::spawn_blocking(move || {
                        run_content_search_stream_sync(
                            &resolved,
                            &pattern,
                            case_sensitive,
                            use_regex,
                            whole_word,
                            limit,
                            Some(task_cancel.as_ref()),
                        )
                    })
                    .await;

                    task_store
                        .active_searches
                        .lock()
                        .await
                        .remove(&task_search_id);

                    let was_cancelled = cancel_flag.load(Ordering::Relaxed);
                    match result {
                        Ok(Ok((groups, truncated, candidate_docs))) => {
                            if was_cancelled {
                                events.emit(
                                    FILE_SEARCH_COMPLETE_EVENT,
                                    serde_json::json!({
                                        "searchId": task_search_id,
                                        "searchKind": "content",
                                        "limit": limit,
                                        "truncated": false,
                                        "cancelled": true,
                                        "totalResults": 0,
                                    }),
                                );
                            } else {
                                let total_groups = groups.len();
                                let matched_lines: usize = groups
                                    .iter()
                                    .filter_map(|g| g.get("contentMatches").and_then(Value::as_array))
                                    .map(Vec::len)
                                    .sum();
                                if !groups.is_empty() {
                                    events.emit(
                                        FILE_SEARCH_PROGRESS_EVENT,
                                        serde_json::json!({
                                            "searchId": task_search_id,
                                            "searchKind": "content",
                                            "results": groups,
                                        }),
                                    );
                                }
                                events.emit(
                                    FILE_SEARCH_COMPLETE_EVENT,
                                    serde_json::json!({
                                        "searchId": task_search_id,
                                        "searchKind": "content",
                                        "limit": limit,
                                        "truncated": truncated,
                                        "totalResults": total_groups,
                                        "searchMetadata": {
                                            "backend": "scan_fallback",
                                            "repoPhase": "ready",
                                            "baseAdvanceInProgress": false,
                                            "workspaceProbePending": false,
                                            "candidateDocs": candidate_docs,
                                            "matchedLines": matched_lines,
                                            "matchedOccurrences": matched_lines,
                                        },
                                    }),
                                );
                            }
                        }
                        Ok(Err(error)) => {
                            events.emit(
                                FILE_SEARCH_ERROR_EVENT,
                                serde_json::json!({
                                    "searchId": task_search_id,
                                    "searchKind": "content",
                                    "error": error,
                                }),
                            );
                        }
                        Err(join_err) => {
                            events.emit(
                                FILE_SEARCH_ERROR_EVENT,
                                serde_json::json!({
                                    "searchId": task_search_id,
                                    "searchKind": "content",
                                    "error": format!("Content search task panicked: {join_err}"),
                                }),
                            );
                        }
                    }
                });

                Ok(serde_json::json!({
                    "searchId": search_id,
                    "limit": limit,
                }))
            }
        });
    }

    // 33. get_external_source_control_snapshot
    {
        router.register(
            "get_external_source_control_snapshot",
            |_params, _events| async move { Ok(external_source_availability()) },
        );
    }
}

fn register_acp_lifecycle_commands(router: &mut DaemonRouter, store: &Arc<InfraExtStore>) {
    // 34. load_acp_json_config
    {
        let store = Arc::clone(store);
        router.register("load_acp_json_config", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                if let Ok(val) = store.config_store.get_path(Some("acp_clients")).await {
                    if let Some(normalized) = normalize_acp_config_value(val) {
                        let text = serde_json::to_string_pretty(&normalized)
                            .map_err(|e| format!("Failed to serialize ACP config: {e}"))?;
                        return Ok(Value::String(text));
                    }
                }
                let path = store.acp_config_path();
                let app_config_path = store.config_store.path().to_path_buf();
                let text = tokio::task::spawn_blocking(move || {
                    load_acp_config_text(&path, Some(&app_config_path))
                })
                .await
                .map_err(|e| format!("Load ACP config task failed: {e}"))??;
                Ok(Value::String(text))
            }
        });
    }

    // 35. save_acp_json_config
    {
        let store = Arc::clone(store);
        router.register("save_acp_json_config", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let raw_json = req
                    .get("jsonConfig")
                    .or_else(|| req.get("json_config"))
                    .or_else(|| params.get("jsonConfig"))
                    .or_else(|| params.get("json_config"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing 'jsonConfig' string parameter".to_string())?
                    .to_string();
                let parsed = parse_acp_config_text(&raw_json)?;
                store
                    .config_store
                    .set_path("acp_clients", parsed.clone(), &events)
                    .await?;
                let path = store.acp_config_path();
                tokio::task::spawn_blocking(move || atomic_write_json(&path, &parsed))
                    .await
                    .map_err(|e| format!("Save ACP config task failed: {e}"))??;
                events.emit(
                    "acp://config-changed",
                    serde_json::json!({ "updatedAt": now_iso_utc() }),
                );
                Ok(Value::Null)
            }
        });
    }

    // 36. probe_acp_client_requirements
    {
        let store = Arc::clone(store);
        router.register("probe_acp_client_requirements", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let preloaded = store
                    .config_store
                    .get_path(Some("acp_clients"))
                    .await
                    .ok()
                    .and_then(normalize_acp_config_value);
                let path = store.acp_config_path();
                let app_config_path = store.config_store.path().to_path_buf();
                let probes = tokio::task::spawn_blocking(move || {
                    probe_acp_requirements_sync(&path, Some(&app_config_path), preloaded)
                })
                .await
                .map_err(|e| format!("Probe ACP requirements task failed: {e}"))?;
                Ok(Value::Array(probes))
            }
        });
    }

    // 37. predownload_acp_client_adapter
    {
        let store = Arc::clone(store);
        router.register("predownload_acp_client_adapter", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let client_id = param_str(req, &["clientId", "client_id"])
                    .ok_or_else(|| "Missing 'clientId' parameter".to_string())?
                    .to_string();

                let preset = find_builtin_acp_preset(&client_id);
                let adapter_pkg = preset.and_then(|p| p.adapter_package.or(p.install_package));
                let adapter_dir = store
                    .base_dir
                    .join("acp_adapters")
                    .join(sanitize_id(&client_id));

                let mut installed_pkg: Option<String> = None;
                if let Some(pkg) = adapter_pkg {
                    let npm = which_executable("npm", None).ok_or_else(|| {
                        format!("npm is not available on PATH to predownload adapter '{pkg}' for '{client_id}'")
                    })?;
                    fs::create_dir_all(&adapter_dir)
                        .map_err(|e| format!("Failed to create adapter directory: {e}"))?;
                    let prefix_str = adapter_dir.to_string_lossy().into_owned();
                    run_package_install_command(
                        &npm,
                        &["install", "--prefix", &prefix_str, pkg],
                        ACP_NPM_ADAPTER_TIMEOUT_SECS,
                        &format!("ACP adapter predownload ({pkg})"),
                    )
                    .await?;
                    installed_pkg = Some(pkg.to_string());
                } else {
                    let tool_cmd = preset.map_or(client_id.as_str(), |p| p.tool_command);
                    if which_executable(tool_cmd, None).is_none() {
                        return Err(format!(
                            "ACP client '{client_id}' ('{tool_cmd}') has no downloadable npm adapter and was not found on PATH"
                        ));
                    }
                }

                let marker_path = store
                    .base_dir
                    .join("acp_adapters")
                    .join(format!("{}.json", sanitize_id(&client_id)));
                atomic_write_json(
                    &marker_path,
                    &serde_json::json!({
                        "clientId": client_id,
                        "package": installed_pkg,
                        "prefixDir": strip_windows_verbatim(adapter_dir),
                        "preparedAt": now_iso_utc(),
                        "status": "ready",
                    }),
                )?;
                store
                    .acp_runtime
                    .lock()
                    .await
                    .downloaded_adapters
                    .insert(client_id.clone());
                events.emit(
                    "acp://requirements-changed",
                    serde_json::json!({ "clientId": client_id, "action": "predownload" }),
                );
                Ok(Value::Null)
            }
        });
    }

    // 38. install_acp_client_cli
    {
        let store = Arc::clone(store);
        router.register("install_acp_client_cli", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let client_id = param_str(req, &["clientId", "client_id"])
                    .ok_or_else(|| "Missing 'clientId' parameter".to_string())?
                    .to_string();

                let preset = find_builtin_acp_preset(&client_id);
                let tool_cmd = preset.map_or(client_id.as_str(), |p| p.tool_command);
                if which_executable(tool_cmd, None).is_none() {
                    if let Some(pkg) = preset.and_then(|p| p.install_package) {
                        let npm = which_executable("npm", None).ok_or_else(|| {
                            format!("npm is not available on PATH; install Node.js/npm before installing '{pkg}'")
                        })?;
                        run_package_install_command(
                            &npm,
                            &["install", "-g", pkg],
                            ACP_CLI_INSTALL_TIMEOUT_SECS,
                            &format!("ACP CLI install ({pkg})"),
                        )
                        .await?;
                    } else if client_id == "omp" {
                        let bun = which_executable("bun", None).ok_or_else(|| {
                            "Oh My Pi (omp) requires bun on PATH (`bun install -g @oh-my-pi/pi-coding-agent`)".to_string()
                        })?;
                        run_package_install_command(
                            &bun,
                            &["install", "-g", "@oh-my-pi/pi-coding-agent"],
                            ACP_CLI_INSTALL_TIMEOUT_SECS,
                            "ACP CLI install (@oh-my-pi/pi-coding-agent)",
                        )
                        .await?;
                    } else {
                        return Err(format!(
                            "ACP client '{client_id}' CLI '{tool_cmd}' is user-managed and cannot be auto-installed"
                        ));
                    }
                }

                let resolved = which_executable(tool_cmd, None).map(strip_windows_verbatim);
                let marker_path = store
                    .base_dir
                    .join("acp_adapters")
                    .join(format!("{}-cli.json", sanitize_id(&client_id)));
                atomic_write_json(
                    &marker_path,
                    &serde_json::json!({
                        "clientId": client_id,
                        "checkedAt": now_iso_utc(),
                        "installed": resolved.is_some(),
                        "resolvedPath": resolved,
                    }),
                )?;
                events.emit(
                    "acp://requirements-changed",
                    serde_json::json!({ "clientId": client_id, "action": "install_cli" }),
                );
                Ok(Value::Null)
            }
        });
    }

    // 39. stop_acp_client
    {
        let store = Arc::clone(store);
        router.register("stop_acp_client", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let client_id = param_str(req, &["clientId", "client_id"])
                    .ok_or_else(|| "Missing 'clientId' parameter".to_string())?
                    .to_string();

                if let Some((_, client)) = store.acp_live.live_clients.remove(&client_id) {
                    client.shutdown("ACP client stopped").await;
                }
                cancel_pending_permissions_for_client(&store.acp_live, &client_id);
                for mut entry in store.acp_live.session_meta.iter_mut() {
                    if entry.value().client_id == client_id {
                        let meta = entry.value_mut();
                        meta.agent_disconnected = true;
                        if let Some(tid) = meta.stream.turn_id.take() {
                            meta.cancelled_turns.insert(tid);
                        }
                    }
                }

                {
                    let mut rt = store.acp_runtime.lock().await;
                    rt.client_statuses
                        .insert(client_id.clone(), "stopped".to_string());
                    for session in rt.sessions.values_mut() {
                        if session.client_id == client_id {
                            if let Some(turn_id) = session.active_turn_id.take() {
                                session.cancelled_turns.insert(turn_id);
                            }
                        }
                    }
                }
                events.emit(
                    "acp://client-status-changed",
                    serde_json::json!({ "clientId": client_id, "status": "stopped" }),
                );
                Ok(Value::Null)
            }
        });
    }

    // 40. submit_acp_permission_response
    {
        let store = Arc::clone(store);
        router.register("submit_acp_permission_response", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let permission_id = param_str(req, &["permissionId", "permission_id"])
                    .ok_or_else(|| "Missing 'permissionId' parameter".to_string())?
                    .to_string();
                let approve = param_bool(req, &["approve"]).unwrap_or(false);
                let option_id = param_str(req, &["optionId", "option_id"]).map(str::to_string);

                let resolved = if let Some((_, pending)) =
                    store.acp_live.pending_permissions.remove(&permission_id)
                {
                    pending
                        .sender
                        .send(AcpPermissionDecision {
                            approve,
                            option_id: option_id.clone(),
                        })
                        .is_ok()
                } else {
                    false
                };

                let record = serde_json::json!({
                    "permissionId": permission_id,
                    "approve": approve,
                    "optionId": option_id,
                    "resolved": resolved,
                    "resolvedAt": now_iso_utc(),
                });
                store
                    .acp_runtime
                    .lock()
                    .await
                    .permission_decisions
                    .insert(permission_id.clone(), record.clone());
                events.emit("agentic://acp-permission-resolved", record);
                Ok(serde_json::json!({
                    "permissionId": permission_id,
                    "resolved": resolved,
                }))
            }
        });
    }

    // 41. create_acp_flow_session
    {
        let store = Arc::clone(store);
        router.register("create_acp_flow_session", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let client_id = param_str(req, &["clientId", "client_id"])
                    .ok_or_else(|| "Missing 'clientId' parameter".to_string())?
                    .to_string();
                let session_id = format!("acp-session-{}", Uuid::new_v4().simple());
                let session_name = param_str(req, &["sessionName", "session_name"])
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("{client_id} session"));
                let agent_type = format!("acp:{client_id}");

                let workspace_id = param_str(req, &["workspaceId", "workspace_id"]);
                let workspace_path = param_str(req, &["workspacePath", "workspace_path"]);
                let cwd_path = match (workspace_id, workspace_path) {
                    (Some(_), _) | (_, Some(_)) => store
                        .resolve_workspace_root(workspace_id, workspace_path)
                        .await
                        .ok(),
                    (None, None) => std::env::current_dir().ok(),
                };
                let cwd_str = cwd_path
                    .as_ref()
                    .map(|p| strip_windows_verbatim(p.clone()))
                    .unwrap_or_else(|| ".".to_string());

                let (client, default_model) =
                    ensure_acp_live_client(&store, &client_id, cwd_path.as_deref(), &events).await?;

                let new_sess_resp = client
                    .send_request(
                        "session/new",
                        serde_json::json!({
                            "cwd": cwd_str,
                            "mcpServers": [],
                        }),
                        Some(ACP_RPC_TIMEOUT_SECS),
                    )
                    .await
                    .map_err(|err| {
                        format!(
                            "ACP session/new failed for '{client_id}': {}",
                            err.display_message()
                        )
                    })?;

                let remote_session_id = new_sess_resp
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("remote-{}", Uuid::new_v4().simple()));

                let mut meta = AcpSessionLiveMeta {
                    client_id: client_id.clone(),
                    remote_session_id: remote_session_id.clone(),
                    ..AcpSessionLiveMeta::default()
                };
                extract_models_and_config_from_session_response(&new_sess_resp, &mut meta);

                if let Some(ref model_override) = default_model {
                    if meta.current_model_id.as_deref() != Some(model_override.as_str()) {
                        let _ = client
                            .send_request(
                                "session/set_model",
                                serde_json::json!({
                                    "sessionId": remote_session_id,
                                    "modelId": model_override,
                                }),
                                Some(ACP_RPC_TIMEOUT_SECS),
                            )
                            .await;
                        meta.current_model_id = Some(model_override.clone());
                    }
                }

                let commands = meta
                    .available_commands
                    .clone()
                    .unwrap_or_else(|| default_acp_commands_for_client(&client_id));

                store.acp_live.remote_to_flow.insert(
                    (client_id.clone(), remote_session_id.clone()),
                    session_id.clone(),
                );
                store
                    .acp_live
                    .session_meta
                    .insert(session_id.clone(), meta.clone());

                let mut rt = store.acp_runtime.lock().await;
                rt.client_statuses
                    .insert(client_id.clone(), "running".to_string());
                rt.sessions.insert(
                    session_id.clone(),
                    AcpSessionState {
                        client_id: client_id.clone(),
                        remote_session_id: Some(remote_session_id),
                        current_model_id: meta.current_model_id,
                        config_values: meta.config_values,
                        active_turn_id: None,
                        cancelled_turns: BoundedLruSet::new(MAX_ACP_CANCELLED_TURNS),
                    },
                );
                drop(rt);

                events.emit(
                    "acp://client-status-changed",
                    serde_json::json!({ "clientId": client_id, "status": "running" }),
                );
                events.emit(
                    "agentic://acp-available-commands-updated",
                    serde_json::json!({
                        "sessionId": session_id,
                        "clientId": client_id,
                        "commands": commands,
                    }),
                );
                events.emit(
                    "agentic://acp-session-options-changed",
                    serde_json::json!({
                        "sessionId": session_id,
                        "clientId": client_id,
                    }),
                );

                Ok(serde_json::json!({
                    "sessionId": session_id,
                    "sessionName": session_name,
                    "agentType": agent_type,
                }))
            }
        });
    }

    // 42. start_acp_dialog_turn
    {
        let store = Arc::clone(store);
        router.register("start_acp_dialog_turn", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let session_id = param_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?
                    .to_string();
                let client_id = param_str(req, &["clientId", "client_id"])
                    .ok_or_else(|| "Missing 'clientId' parameter".to_string())?
                    .to_string();
                let turn_id = param_str(req, &["turnId", "turn_id"])
                    .ok_or_else(|| "Missing 'turnId' parameter".to_string())?
                    .to_string();
                let user_input = req
                    .get("userInput")
                    .or_else(|| req.get("user_input"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing 'userInput' parameter".to_string())?
                    .to_string();
                let timeout_seconds = param_u64(req, &["timeoutSeconds", "timeout_seconds"]);

                let client = store
                    .acp_live
                    .live_clients
                    .get(&client_id)
                    .map(|e| e.clone())
                    .filter(|c| c.is_alive())
                    .ok_or_else(|| {
                        format!(
                            "ACP client '{client_id}' is not running; call create_acp_flow_session first"
                        )
                    })?;

                let remote_session_id = store
                    .acp_live
                    .session_meta
                    .get(&session_id)
                    .map(|m| m.remote_session_id.clone())
                    .filter(|s| !s.is_empty());

                let remote_session_id = match remote_session_id {
                    Some(id) => id,
                    None => {
                        let rt = store.acp_runtime.lock().await;
                        rt.sessions
                            .get(&session_id)
                            .and_then(|s| s.remote_session_id.clone())
                            .ok_or_else(|| {
                                format!("Unknown ACP session '{session_id}'; create_acp_flow_session first")
                            })?
                    }
                };

                let mut prompt_blocks: Vec<Value> = Vec::new();
                if !user_input.trim().is_empty() {
                    prompt_blocks.push(serde_json::json!({
                        "type": "text",
                        "text": user_input,
                    }));
                }
                if let Some(attachments) = req.get("attachments").and_then(Value::as_array) {
                    for block in attachments {
                        prompt_blocks.push(block.clone());
                    }
                }
                if let Some(images) = req
                    .get("imageContexts")
                    .or_else(|| req.get("image_contexts"))
                    .and_then(Value::as_array)
                {
                    for img in images {
                        if let Some(data_url) = img
                            .get("dataUrl")
                            .or_else(|| img.get("data_url"))
                            .and_then(Value::as_str)
                        {
                            if let Some((header, b64)) = data_url.split_once(";base64,") {
                                if let Some(mime) = header.strip_prefix("data:") {
                                    prompt_blocks.push(serde_json::json!({
                                        "type": "image",
                                        "mimeType": mime,
                                        "data": b64,
                                    }));
                                }
                            }
                        }
                    }
                }
                if prompt_blocks.is_empty() {
                    return Err("An ACP dialog turn requires text or an attachment".to_string());
                }

                if let Some(mut meta) = store.acp_live.session_meta.get_mut(&session_id) {
                    meta.stream = AcpTurnStreamState {
                        turn_id: Some(turn_id.clone()),
                        ..AcpTurnStreamState::default()
                    };
                    meta.cancelled_turns.remove(&turn_id);
                }

                {
                    let mut rt = store.acp_runtime.lock().await;
                    rt.client_statuses
                        .insert(client_id.clone(), "running".to_string());
                    let entry = rt.sessions.get_or_insert_with(session_id.clone(), || AcpSessionState {
                        client_id: client_id.clone(),
                        remote_session_id: Some(remote_session_id.clone()),
                        ..AcpSessionState::default()
                    });
                    entry.active_turn_id = Some(turn_id.clone());
                }

                events.emit(
                    "agentic://acp-turn-started",
                    serde_json::json!({
                        "sessionId": session_id,
                        "clientId": client_id,
                        "turnId": turn_id,
                        "inputLength": user_input.len(),
                    }),
                );
                events.emit(
                    "agentic://dialog-turn-started",
                    serde_json::json!({
                        "sessionId": session_id,
                        "turnId": turn_id,
                        "clientId": client_id,
                    }),
                );

                let store_bg = Arc::clone(&store);
                let events_bg = events.clone();
                let flow_sid = session_id.clone();
                let tid = turn_id.clone();
                tokio::spawn(async move {
                    let prompt_res = client
                        .send_request(
                            "session/prompt",
                            serde_json::json!({
                                "sessionId": remote_session_id,
                                "prompt": prompt_blocks,
                            }),
                            timeout_seconds,
                        )
                        .await;

                    let (final_text, was_cancelled) = {
                        let mut text = None;
                        let mut cancelled = false;
                        if let Some(mut meta) = store_bg.acp_live.session_meta.get_mut(&flow_sid) {
                            let meta_ref = meta.value_mut();
                            close_active_round_if_any(
                                &mut meta_ref.stream,
                                &flow_sid,
                                &tid,
                                &events_bg,
                            );
                            if !meta_ref.stream.last_round_text.trim().is_empty() {
                                text = Some(meta_ref.stream.last_round_text.trim().to_string());
                            }
                            if meta_ref.stream.turn_id.as_deref() == Some(tid.as_str()) {
                                meta_ref.stream.turn_id = None;
                            }
                            cancelled = meta_ref.cancelled_turns.contains(&tid);
                        }
                        {
                            let mut rt = store_bg.acp_runtime.lock().await;
                            if let Some(sess) = rt.sessions.get_mut(&flow_sid) {
                                if sess.active_turn_id.as_deref() == Some(tid.as_str()) {
                                    sess.active_turn_id = None;
                                }
                                if sess.cancelled_turns.contains(&tid) {
                                    cancelled = true;
                                }
                            }
                        }
                        (text, cancelled)
                    };

                    match prompt_res {
                        Ok(val) => {
                            let stop_reason = val
                                .get("stopReason")
                                .and_then(Value::as_str)
                                .unwrap_or("end_turn");
                            if was_cancelled || stop_reason == "cancelled" {
                                events_bg.emit(
                                    "agentic://dialog-turn-cancelled",
                                    serde_json::json!({
                                        "sessionId": flow_sid,
                                        "turnId": tid,
                                        "subagentParentInfo": Value::Null,
                                        "partialRecoveryReason": Value::Null,
                                        "finalText": Value::Null,
                                    }),
                                );
                            } else {
                                events_bg.emit(
                                    "agentic://dialog-turn-completed",
                                    serde_json::json!({
                                        "sessionId": flow_sid,
                                        "turnId": tid,
                                        "stopReason": stop_reason,
                                        "subagentParentInfo": Value::Null,
                                        "partialRecoveryReason": Value::Null,
                                        "finalText": final_text,
                                    }),
                                );
                            }
                        }
                        Err(err) => {
                            if was_cancelled {
                                events_bg.emit(
                                    "agentic://dialog-turn-cancelled",
                                    serde_json::json!({
                                        "sessionId": flow_sid,
                                        "turnId": tid,
                                        "subagentParentInfo": Value::Null,
                                        "partialRecoveryReason": Value::Null,
                                        "finalText": Value::Null,
                                    }),
                                );
                            } else {
                                events_bg.emit(
                                    "agentic://dialog-turn-failed",
                                    serde_json::json!({
                                        "sessionId": flow_sid,
                                        "turnId": tid,
                                        "error": err.display_message(),
                                        "subagentParentInfo": Value::Null,
                                    }),
                                );
                            }
                        }
                    }
                });

                Ok(Value::Null)
            }
        });
    }

    // 43. cancel_acp_dialog_turn
    {
        let store = Arc::clone(store);
        router.register("cancel_acp_dialog_turn", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let session_id = param_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?
                    .to_string();
                let client_id = param_str(req, &["clientId", "client_id"])
                    .ok_or_else(|| "Missing 'clientId' parameter".to_string())?
                    .to_string();
                let turn_id = param_str(req, &["turnId", "turn_id"]).map(str::to_string);

                let (cancelled_id, remote_session_id) = {
                    let mut rt = store.acp_runtime.lock().await;
                    if let Some(session) = rt.sessions.get_mut(&session_id) {
                        let target = turn_id.clone().or_else(|| session.active_turn_id.take());
                        if let Some(ref tid) = target {
                            if session.active_turn_id.as_deref() == Some(tid.as_str()) {
                                session.active_turn_id = None;
                            }
                            session.cancelled_turns.insert(tid.clone());
                        }
                        (target, session.remote_session_id.clone())
                    } else {
                        (turn_id, None)
                    }
                };

                let remote_sid = if let Some(mut meta) = store.acp_live.session_meta.get_mut(&session_id) {
                    if let Some(ref tid) = cancelled_id {
                        meta.cancelled_turns.insert(tid.clone());
                    }
                    if meta.stream.turn_id.as_deref() == cancelled_id.as_deref() {
                        meta.stream.turn_id = None;
                    }
                    Some(meta.remote_session_id.clone())
                } else {
                    remote_session_id
                };

                if let (Some(client), Some(rsid)) = (
                    store
                        .acp_live
                        .live_clients
                        .get(&client_id)
                        .map(|e| e.clone())
                        .filter(|c| c.is_alive()),
                    remote_sid,
                ) {
                    let _ = client.send_notification(
                        "session/cancel",
                        serde_json::json!({ "sessionId": rsid }),
                    );
                }

                events.emit(
                    "agentic://acp-turn-cancelled",
                    serde_json::json!({
                        "sessionId": session_id,
                        "clientId": client_id,
                        "turnId": cancelled_id,
                    }),
                );
                Ok(Value::Null)
            }
        });
    }

    // 44. get_acp_session_options
    {
        let store = Arc::clone(store);
        router.register("get_acp_session_options", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let session_id = param_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?;
                let client_id = param_str(req, &["clientId", "client_id"])
                    .ok_or_else(|| "Missing 'clientId' parameter".to_string())?;
                let live_meta = store
                    .acp_live
                    .session_meta
                    .get(session_id)
                    .map(|m| m.value().clone());
                let rt = store.acp_runtime.lock().await;
                let session = rt.sessions.get(session_id);
                Ok(build_acp_session_options_with_live(
                    client_id,
                    session,
                    live_meta.as_ref(),
                ))
            }
        });
    }

    // 45. get_acp_session_commands
    {
        let store = Arc::clone(store);
        router.register("get_acp_session_commands", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let client_id = param_str(req, &["clientId", "client_id"]).unwrap_or("acp");
                if let Some(session_id) = param_str(req, &["sessionId", "session_id"]) {
                    if let Some(meta) = store.acp_live.session_meta.get(session_id) {
                        if let Some(cmds) = &meta.available_commands {
                            return Ok(Value::Array(cmds.clone()));
                        }
                    }
                }
                Ok(Value::Array(default_acp_commands_for_client(client_id)))
            }
        });
    }

    // 46. set_acp_session_model
    {
        let store = Arc::clone(store);
        router.register("set_acp_session_model", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let session_id = param_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?
                    .to_string();
                let client_id = param_str(req, &["clientId", "client_id"])
                    .ok_or_else(|| "Missing 'clientId' parameter".to_string())?
                    .to_string();
                let model_id = param_str(req, &["modelId", "model_id"])
                    .ok_or_else(|| "Missing 'modelId' parameter".to_string())?
                    .to_string();

                let live_info = store
                    .acp_live
                    .session_meta
                    .get(&session_id)
                    .map(|m| (m.remote_session_id.clone(), m.model_config_id.clone()));
                let live_client = store
                    .acp_live
                    .live_clients
                    .get(&client_id)
                    .map(|e| e.clone())
                    .filter(|c| c.is_alive());

                if let (Some(client), Some((rsid, model_cfg_id))) = (live_client, live_info) {
                    if let Some(cfg_id) = model_cfg_id {
                        match client
                            .send_request(
                                "session/set_config_option",
                                serde_json::json!({
                                    "sessionId": rsid,
                                    "configId": cfg_id,
                                    "value": model_id,
                                }),
                                Some(ACP_RPC_TIMEOUT_SECS),
                            )
                            .await
                        {
                            Ok(resp) => {
                                if let Some(mut meta) = store.acp_live.session_meta.get_mut(&session_id) {
                                    extract_models_and_config_from_session_response(&resp, meta.value_mut());
                                    meta.current_model_id = Some(model_id.clone());
                                }
                            }
                            Err(err) if err.is_method_not_found() => {}
                            Err(err) => return Err(err.display_message()),
                        }
                    } else {
                        match client
                            .send_request(
                                "session/set_model",
                                serde_json::json!({
                                    "sessionId": rsid,
                                    "modelId": model_id,
                                }),
                                Some(ACP_RPC_TIMEOUT_SECS),
                            )
                            .await
                        {
                            Ok(_) => {}
                            Err(err) if err.is_method_not_found() => {}
                            Err(err) => return Err(err.display_message()),
                        }
                    }
                }

                if let Some(mut meta) = store.acp_live.session_meta.get_mut(&session_id) {
                    meta.current_model_id = Some(model_id.clone());
                }
                let live_snapshot = store
                    .acp_live
                    .session_meta
                    .get(&session_id)
                    .map(|m| m.value().clone());

                let options = {
                    let mut rt = store.acp_runtime.lock().await;
                    let session = rt.sessions.get_or_insert_with(session_id.clone(), || AcpSessionState {
                        client_id: client_id.clone(),
                        ..AcpSessionState::default()
                    });
                    session.current_model_id = Some(model_id);
                    build_acp_session_options_with_live(
                        &client_id,
                        Some(session),
                        live_snapshot.as_ref(),
                    )
                };

                events.emit(
                    "agentic://acp-session-options-changed",
                    serde_json::json!({
                        "sessionId": session_id,
                        "clientId": client_id,
                    }),
                );
                Ok(options)
            }
        });
    }

    // 47. set_acp_session_config_option
    {
        let store = Arc::clone(store);
        router.register("set_acp_session_config_option", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let session_id = param_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?
                    .to_string();
                let client_id = param_str(req, &["clientId", "client_id"])
                    .ok_or_else(|| "Missing 'clientId' parameter".to_string())?
                    .to_string();
                let config_id = param_str(req, &["configId", "config_id"])
                    .ok_or_else(|| "Missing 'configId' parameter".to_string())?
                    .to_string();
                let raw_value = req
                    .get("value")
                    .cloned()
                    .ok_or_else(|| "Missing 'value' parameter".to_string())?;
                let inner_val = raw_value
                    .get("value")
                    .cloned()
                    .unwrap_or(raw_value);

                let remote_sid = store
                    .acp_live
                    .session_meta
                    .get(&session_id)
                    .map(|m| m.remote_session_id.clone());
                let live_client = store
                    .acp_live
                    .live_clients
                    .get(&client_id)
                    .map(|e| e.clone())
                    .filter(|c| c.is_alive());

                if let (Some(client), Some(rsid)) = (live_client, remote_sid) {
                    match client
                        .send_request(
                            "session/set_config_option",
                            serde_json::json!({
                                "sessionId": rsid,
                                "configId": config_id,
                                "value": inner_val,
                            }),
                            Some(ACP_RPC_TIMEOUT_SECS),
                        )
                        .await
                    {
                        Ok(resp) => {
                            if let Some(mut meta) = store.acp_live.session_meta.get_mut(&session_id) {
                                extract_models_and_config_from_session_response(&resp, meta.value_mut());
                            }
                        }
                        Err(err) if err.is_method_not_found() => {}
                        Err(err) => return Err(err.display_message()),
                    }
                }

                if let Some(mut meta) = store.acp_live.session_meta.get_mut(&session_id) {
                    meta.config_values
                        .insert(config_id.clone(), inner_val.clone());
                }
                let live_snapshot = store
                    .acp_live
                    .session_meta
                    .get(&session_id)
                    .map(|m| m.value().clone());

                let options = {
                    let mut rt = store.acp_runtime.lock().await;
                    let session = rt.sessions.get_or_insert_with(session_id.clone(), || AcpSessionState {
                        client_id: client_id.clone(),
                        ..AcpSessionState::default()
                    });
                    session.config_values.insert(config_id, inner_val);
                    build_acp_session_options_with_live(
                        &client_id,
                        Some(session),
                        live_snapshot.as_ref(),
                    )
                };

                events.emit(
                    "agentic://acp-session-options-changed",
                    serde_json::json!({
                        "sessionId": session_id,
                        "clientId": client_id,
                    }),
                );
                Ok(options)
            }
        });
    }

    // 48. initialize_acp_clients
    {
        let store = Arc::clone(store);
        router.register("initialize_acp_clients", move |_params, events| {
            let store = Arc::clone(&store);
            async move {
                let parsed_cfg = load_acp_config_value(&store).await;
                let configured_clients = parsed_cfg.as_ref().and_then(extract_acp_clients_map);

                let mut merged_ids: Vec<String> = Vec::new();
                let mut seen: HashSet<String> = HashSet::new();
                let mut disabled_ids: HashSet<String> = HashSet::new();

                for preset in BUILTIN_ACP_PRESETS {
                    let id = preset.id.to_string();
                    let enabled = configured_clients
                        .and_then(|map| map.get(preset.id))
                        .and_then(|c| c.get("enabled"))
                        .and_then(Value::as_bool)
                        .unwrap_or(true);
                    if !enabled {
                        disabled_ids.insert(id.clone());
                    }
                    if seen.insert(id.clone()) {
                        merged_ids.push(id);
                    }
                }
                if let Some(configured) = configured_clients {
                    for (client_id, cfg) in configured {
                        let enabled = cfg
                            .get("enabled")
                            .and_then(Value::as_bool)
                            .unwrap_or(true);
                        if !enabled {
                            disabled_ids.insert(client_id.clone());
                        }
                        if seen.insert(client_id.clone()) {
                            merged_ids.push(client_id.clone());
                        }
                    }
                }

                // Stop any live clients that were disabled in configuration.
                let live_ids: Vec<String> = store
                    .acp_live
                    .live_clients
                    .iter()
                    .map(|e| e.key().clone())
                    .collect();
                let mut stopped_ids: HashSet<String> = HashSet::new();
                for live_id in live_ids {
                    if disabled_ids.contains(&live_id) {
                        if let Some((_, client)) = store.acp_live.live_clients.remove(&live_id) {
                            client.shutdown("ACP client disabled in configuration").await;
                        }
                        cancel_pending_permissions_for_client(&store.acp_live, &live_id);
                        for mut entry in store.acp_live.session_meta.iter_mut() {
                            if entry.value().client_id == live_id {
                                entry.value_mut().agent_disconnected = true;
                            }
                        }
                        stopped_ids.insert(live_id);
                    }
                }

                let alive_ids: HashSet<String> = store
                    .acp_live
                    .live_clients
                    .iter()
                    .filter(|e| e.value().is_alive())
                    .map(|e| e.key().clone())
                    .collect();

                {
                    let mut rt = store.acp_runtime.lock().await;
                    for id in &merged_ids {
                        if stopped_ids.contains(id) {
                            rt.client_statuses.insert(id.clone(), "stopped".to_string());
                        } else if alive_ids.contains(id) {
                            rt.client_statuses.insert(id.clone(), "running".to_string());
                        } else {
                            rt.client_statuses
                                .entry(id.clone())
                                .or_insert_with(|| "configured".to_string());
                        }
                    }
                }

                events.emit(
                    "acp://requirements-changed",
                    serde_json::json!({
                        "action": "initialize",
                        "clientCount": merged_ids.len(),
                        "initializedAt": now_iso_utc(),
                    }),
                );
                Ok(Value::Null)
            }
        });
    }

    // 49. get_acp_clients
    {
        let store = Arc::clone(store);
        router.register("get_acp_clients", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let clients = list_acp_clients_info(&store).await;
                Ok(Value::Array(clients))
            }
        });
    }

    // 50. list_acp_clients
    {
        let store = Arc::clone(store);
        router.register("list_acp_clients", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let clients = list_acp_clients_info(&store).await;
                Ok(Value::Array(clients))
            }
        });
    }

    // 51. get_acp_client_models
    {
        let store = Arc::clone(store);
        router.register("get_acp_client_models", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                if param_str(req, &["remoteConnectionId", "remote_connection_id"])
                    .or_else(|| {
                        param_str(&params, &["remoteConnectionId", "remote_connection_id"])
                    })
                    .is_some()
                {
                    return Err(
                        "ACP model discovery is not available for SSH workspaces".to_string()
                    );
                }
                let Some(client_id) = param_str(req, &["clientId", "client_id"])
                    .or_else(|| param_str(&params, &["clientId", "client_id"]))
                    .map(str::to_string)
                else {
                    return Ok(Value::Array(Vec::new()));
                };

                let aliases = acp_client_id_aliases(&client_id);
                let mut seen_ids = HashSet::new();
                let mut live_models = Vec::new();
                for entry in store.acp_live.session_meta.iter() {
                    let meta = entry.value();
                    if !aliases.iter().any(|alias| *alias == meta.client_id) {
                        continue;
                    }
                    for model in &meta.available_models {
                        if let Some(norm) = normalize_acp_model_option(model) {
                            if let Some(id_str) = norm.get("id").and_then(Value::as_str) {
                                if seen_ids.insert(id_str.to_string()) {
                                    live_models.push(norm);
                                }
                            }
                        }
                    }
                }
                if !live_models.is_empty() {
                    return Ok(Value::Array(live_models));
                }

                let cache_path = store.acp_model_catalog_cache_path();
                let cid = client_id.clone();
                let cached = tokio::task::spawn_blocking(move || {
                    read_cached_acp_client_models(&cache_path, &cid)
                })
                .await
                .map_err(|e| format!("Read ACP model catalog cache task failed: {e}"))?;
                Ok(Value::Array(cached))
            }
        });
    }
}

fn register_config_system_preview_control_commands(
    router: &mut DaemonRouter,
    store: &Arc<InfraExtStore>,
) {
    // 48. export_config
    {
        let store = Arc::clone(store);
        router.register("export_config", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let include_secrets = req
                    .get("includeSecrets")
                    .or_else(|| req.get("include_secrets"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let all = store.config_store.get_all().await;
                let payload = if include_secrets {
                    all
                } else {
                    crate::config::redact_sensitive_config(&all)
                };
                Ok(serde_json::json!({
                    "version": "1.0.0",
                    "exportedAt": now_iso_utc(),
                    "appVersion": store.app_version,
                    "redacted": !include_secrets,
                    "config": payload,
                }))
            }
        });
    }

    // 49. import_config
    {
        let store = Arc::clone(store);
        router.register("import_config", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let config_data = req
                    .get("configData")
                    .or_else(|| req.get("config_data"))
                    .ok_or_else(|| "Missing 'configData' parameter".to_string())?;
                let payload = config_data
                    .get("config")
                    .filter(|v| v.is_object())
                    .unwrap_or(config_data);
                let Some(obj) = payload.as_object() else {
                    return Ok(serde_json::json!({
                        "success": false,
                        "importedKeys": [],
                        "errors": ["Imported configuration must be a JSON object"],
                        "warnings": [],
                    }));
                };
                match store.config_store.import_atomic(obj, &events).await {
                    Ok((imported_keys, backup)) => Ok(serde_json::json!({
                        "success": true,
                        "importedKeys": imported_keys,
                        "errors": [],
                        "warnings": [],
                        "backupPath": backup.map(strip_windows_verbatim),
                    })),
                    Err(err) => Ok(serde_json::json!({
                        "success": false,
                        "importedKeys": [],
                        "errors": [err],
                        "warnings": [],
                        "backupPath": Value::Null,
                    })),
                }
            }
        });
    }

    // 50. validate_config
    {
        let store = Arc::clone(store);
        router.register("validate_config", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let all = store.config_store.get_all().await;
                Ok(validate_config_value(&all))
            }
        });
    }

    // 51. get_global_config_health
    {
        let store = Arc::clone(store);
        router.register("get_global_config_health", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let report = global_config_health(store.config_store.path()).await;
                // Keep the original bool RPC contract for clients that did not request details.
                if unwrap_request(&params)["includeDiagnostics"] == true {
                    Ok(report)
                } else {
                    Ok(report["healthy"].clone())
                }
            }
        });
    }

    // 52. export_diagnostics_bundle
    {
        let store = Arc::clone(store);
        router.register("export_diagnostics_bundle", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let config = redact_sensitive_config(&store.config_store.get_all().await);
                let opened = store.workspace_store.get_opened().await;
                let watch_guard = store.file_watch.lock().await;
                let watch_status = watch_guard.status_value();
                let recursive_watches = watch_guard
                    .watches
                    .values()
                    .filter(|entry| entry.recursive)
                    .count();
                drop(watch_guard);
                let acp_guard = store.acp_runtime.lock().await;
                let acp_summary = serde_json::json!({
                    "clientsTracked": acp_guard.client_statuses.len(),
                    "activeSessions": acp_guard.sessions.len(),
                    "downloadedAdapters": acp_guard.downloaded_adapters.len(),
                    "permissionDecisions": acp_guard.permission_decisions.len(),
                });
                drop(acp_guard);
                let ctrl_guard = store.control_host.lock().await;
                let control_summary = serde_json::json!({
                    "surfaceReady": ctrl_guard.surface_ready,
                    "creationApiVersion": ctrl_guard.creation_api_version,
                    "controlResults": ctrl_guard.last_control_results.len(),
                    "ideResults": ctrl_guard.last_ide_results.len(),
                });
                drop(ctrl_guard);
                let uploaded_image_count = store.uploaded_images.lock().await.len();
                let has_drop_preview = store.drop_preview_target.lock().await.is_some();
                let has_picked_element = store.last_picked_element.lock().await.is_some();
                let diag_dir = store.base_dir.join("diagnostics");
                let bundle_name = format!(
                    "flint-diagnostics-{}-{}.json",
                    now_unix_secs(),
                    std::process::id()
                );
                let bundle_path = diag_dir.join(bundle_name);
                let bundle = serde_json::json!({
                    "generatedAt": now_iso_utc(),
                    "appVersion": store.app_version,
                    "platform": std::env::consts::OS,
                    "arch": std::env::consts::ARCH,
                    "openedWorkspaceCount": opened.len(),
                    "fileWatch": watch_status,
                    "recursiveWatchCount": recursive_watches,
                    "acp": acp_summary,
                    "controlHost": control_summary,
                    "uploadedImageCount": uploaded_image_count,
                    "hasDropPreviewTarget": has_drop_preview,
                    "hasPickedElement": has_picked_element,
                    "configSnapshot": config,
                });
                let bundle_path_clone = bundle_path.clone();
                tokio::task::spawn_blocking(move || atomic_write_json(&bundle_path_clone, &bundle))
                    .await
                    .map_err(|e| format!("Export diagnostics task failed: {e}"))??;
                Ok(serde_json::json!({
                    "bundlePath": strip_windows_verbatim(bundle_path),
                }))
            }
        });
    }

    // 53. append_flow_chat_diagnostics
    {
        let store = Arc::clone(store);
        router.register("append_flow_chat_diagnostics", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let entries = req
                    .get("entries")
                    .and_then(Value::as_array)
                    .cloned()
                    .ok_or_else(|| "Missing 'entries' array parameter".to_string())?;
                let log_path = store
                    .base_dir
                    .join("logs")
                    .join("flow-chat-diagnostics.jsonl");
                let count = tokio::task::spawn_blocking(move || -> Result<usize, String> {
                    if let Some(parent) = log_path.parent() {
                        fs::create_dir_all(parent)
                            .map_err(|e| format!("Failed to create logs directory: {e}"))?;
                    }
                    let mut file = OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(&log_path)
                        .map_err(|e| format!("Failed to open diagnostics log: {e}"))?;
                    let mut written = 0usize;
                    for entry in &entries {
                        let line = serde_json::to_string(entry)
                            .map_err(|e| format!("Failed to serialize diagnostic entry: {e}"))?;
                        writeln!(file, "{line}")
                            .map_err(|e| format!("Failed to write diagnostic entry: {e}"))?;
                        written += 1;
                    }
                    file.flush()
                        .map_err(|e| format!("Failed to flush diagnostics log: {e}"))?;
                    Ok(written)
                })
                .await
                .map_err(|e| format!("Append diagnostics task failed: {e}"))??;
                Ok(Value::from(count))
            }
        });
    }

    // 54. download_skill_market (real SkillHub ZIP + npx skills add + local dir import)
    {
        let store = Arc::clone(store);
        router.register("download_skill_market", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let package = param_str(req, &["package", "packageId", "package_id"])
                    .ok_or_else(|| "Missing 'package' parameter".to_string())?
                    .to_string();
                let level = param_str(req, &["level"]);
                let workspace_id = param_str(req, &["workspaceId", "workspace_id"]);
                let workspace_path = param_str(req, &["workspacePath", "workspace_path"]);
                let is_remote = store.is_remote_workspace_id(workspace_id).await;
                let workspace_root = store
                    .resolve_workspace_root(workspace_id, workspace_path)
                    .await
                    .ok();

                let result = crate::skill_market_bridge::download_skill_market(
                    &store.config_store,
                    &store.base_dir,
                    &package,
                    level,
                    workspace_root,
                    is_remote,
                )
                .await?;

                events.emit(
                    "extensions://skills-changed",
                    serde_json::json!({
                        "package": result.package,
                        "installedSkills": result.installed_skills,
                    }),
                );

                serde_json::to_value(result)
                    .map_err(|e| format!("Failed to serialize download_skill_market result: {e}"))
            }
        });
    }

    // 55. app_update_get_status
    {
        let store = Arc::clone(store);
        router.register("app_update_get_status", move |_params, _events| {
            let store = Arc::clone(&store);
            async move { Ok(store.app_update.lock().await.to_status_json()) }
        });
    }

    // 56. app_update_check
    {
        let store = Arc::clone(store);
        router.register("app_update_check", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let (api_base, repo, current_version, prefer_portable) = {
                    let guard = store.app_update.lock().await;
                    (
                        guard.api_base.clone(),
                        guard.repo.clone(),
                        guard.current_version.clone(),
                        guard.install_mode.as_deref() == Some("portable"),
                    )
                };
                let latest = fetch_github_release_for_tag(
                    &api_base, &repo, &current_version, None, prefer_portable,
                ).await?;
                let mut guard = store.app_update.lock().await;
                guard.last_checked_at_utc = Some(now_iso_utc());
                if let Some(release) = latest {
                    let remote_newer = guard.is_newer_tag(&release.tag_name);
                    guard.update_available = guard.staged.is_some() || remote_newer;
                    guard.latest_release = serde_json::to_value(&release).ok();
                } else {
                    guard.update_available = guard.staged.is_some();
                    guard.latest_release = None;
                }
                Ok(guard.to_status_json())
            }
        });
    }

    // 57. app_update_download (real streaming download + SHA-256 verification + atomic staging)
    {
        let store = Arc::clone(store);
        router.register("app_update_download", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                // Same controller-local registry operation as start; never send
                // an update task ID to the currently rendered peer.
                if req["action"].as_str() == Some("cancel") {
                    let id = req["taskId"].as_str().ok_or("Missing taskId")?;
                    let state = store.app_update.lock().await;
                    if state.download_task_id.as_deref() != Some(id) { return Err("Unknown update task".into()); }
                    if let Some(cancel) = &state.cancel_download { cancel.cancel(); }
                    return Ok(state.to_status_json());
                }
                let requested_tag =
                    param_str(req, &["releaseTag", "release_tag"]).map(str::to_string);

                let mut state = store.app_update.lock().await;
                if !state.can_self_update || state.install_mode.as_deref() == Some("unpacked-direct") {
                    return Err(format!("In-place self-update is unavailable ({}). Open the release page.", state.install_mode.as_deref().unwrap_or("not writable")));
                }
                if state.cancel_download.is_some() {
                    if requested_tag.is_some() && requested_tag != state.in_flight_tag {
                        return Err("Another update is downloading".into());
                    }
                    return Ok(state.to_status_json());
                }
                let cancel = tokio_util::sync::CancellationToken::new();
                let (api_base, repo, version, stage_root, portable) = (
                    state.api_base.clone(), state.repo.clone(), state.current_version.clone(),
                    state.stage_root.clone(), state.install_mode.as_deref() == Some("portable"),
                );
                let cached = state.latest_release.as_ref()
                    .and_then(|v| serde_json::from_value::<RemoteReleaseInfoDto>(v.clone()).ok())
                    .filter(|r| requested_tag.as_ref().is_none_or(|t| *t == r.tag_name));
                state.in_flight_tag = requested_tag.clone();
                state.download_task_id = Some(Uuid::new_v4().to_string());
                state.cancel_download = Some(cancel.clone());
                state.download_phase = "downloading".into();
                state.download_release_tag = requested_tag.clone();
                state.downloaded_bytes = 0;
                state.total_bytes = cached
                    .as_ref()
                    .and_then(|r| (r.asset_size > 0).then_some(r.asset_size));
                state.percent = Some(0.0);
                state.download_error = None;
                let receipt = state.to_status_json();
                events.emit(APP_UPDATE_PROGRESS_EVENT, receipt["download"].clone());
                drop(state);

                tokio::spawn(async move {
                    let work = async {
                        let release = match cached {
                            Some(r) => r,
                            None => fetch_github_release_for_tag(
                                &api_base, &repo, &version, requested_tag.as_deref(), portable,
                            ).await?.ok_or_else(|| format!("No compatible Electron package for this installation. Open https://github.com/{repo}/releases"))?,
                        };
                        {
                            let mut state = store.app_update.lock().await;
                            state.last_checked_at_utc = Some(now_iso_utc());
                            state.update_available = state.staged.is_some() || state.is_newer_tag(&release.tag_name);
                            state.latest_release = serde_json::to_value(&release).ok();
                            state.in_flight_tag = Some(release.tag_name.clone());
                            state.download_release_tag = Some(release.tag_name.clone());
                        }
                        download_verify_and_stage_electron_update(&store, &events, &stage_root, &release, &version).await
                    };
                    let result = tokio::select! {
                        biased;
                        _ = cancel.cancelled() => None,
                        result = work => Some(result),
                    };
                    let mut state = store.app_update.lock().await;
                    state.cancel_download = None;
                    state.in_flight_tag = None;
                    match result {
                        Some(Ok(staged)) => {
                            state.downloaded_bytes = staged["binaryBytes"].as_u64().unwrap_or(0);
                            state.total_bytes = Some(state.downloaded_bytes);
                            state.percent = Some(100.0);
                            state.verified_slot = Some(staged.clone());
                            state.staged = Some(staged);
                            state.update_available = true;
                            state.download_phase = "ready".into();
                        }
                        Some(Err(err)) => {
                            state.download_phase = "error".into();
                            state.download_error = Some(err);
                        }
                        None => state.download_phase = "cancelled".into(),
                    }
                    events.emit(APP_UPDATE_PROGRESS_EVENT, state.to_status_json()["download"].clone());
                });
                Ok(receipt)
            }
        });
    }
    // 58. app_update_apply_and_restart (verified staged artifact -> Electron host apply)
    {
        let store = Arc::clone(store);
        router.register("app_update_apply_and_restart", move |_params, events| {
            let store = Arc::clone(&store);
            async move {
                let (install_mode, stage_root, staged, release_url, cached, api_base, repo, version) = {
                    let guard = store.app_update.lock().await;
                    if guard.install_mode.as_deref() == Some("unpacked-direct")
                        || !guard.can_self_update
                    {
                        return Err(
                            "In-place self-update apply is disabled for this Electron installation; open the GitHub Release page to upgrade safely."
                                .to_string(),
                        );
                    }
                    let Some(staged) = guard.staged.clone() else {
                        return Err("No staged update is ready to apply".to_string());
                    };
                    if guard.cancel_download.is_some() { return Err("An update is downloading".into()); }
                    let release_url = format!("https://github.com/{}/releases", guard.repo);
                    (guard.install_mode.clone(), guard.stage_root.clone(), staged.clone(), release_url,
                        guard.verified_slot.as_ref() == Some(&staged), guard.api_base.clone(), guard.repo.clone(), guard.current_version.clone())
                };

                if staged["checksumVerified"].as_bool() != Some(true) {
                    // Upgrade compatibility: old unchecked slots are manual-only.
                    events.emit("host://app-update-apply", serde_json::json!({ "releaseUrl": release_url }));
                    return Ok(Value::Null);
                }
                let name = staged["assetName"].as_str().ok_or("Missing staged artifact name")?;
                let portable = install_mode.as_deref() == Some("portable");
                if score_electron_release_asset(name, std::env::consts::OS, std::env::consts::ARCH, portable).is_none() {
                    return Err("Staged artifact is incompatible with this host".into());
                }
                if !cached {
                    // After daemon restart the manifest on disk is not a trust anchor.
                    let tag = staged["releaseTag"].as_str().ok_or("Missing staged release tag")?;
                    let mirror_base = resolve_update_mirror_base(&api_base, &repo);
                    let digest = refetch_staged_publisher_digest_with_mirror(
                        &api_base,
                        &repo,
                        &version,
                        tag,
                        name,
                        portable,
                        mirror_base.as_deref(),
                    )
                    .await;
                    let Ok(sha) = digest else {
                        // A persisted verification bit or a network failure is
                        // not authorization. Offer the publisher page, not a path.
                        events.emit("host://app-update-apply", serde_json::json!({ "releaseUrl": release_url }));
                        return Ok(Value::Null);
                    };
                    if staged["binarySha256"].as_str() != Some(&sha) {
                        return Err("Publisher checksum does not match the staged manifest".into());
                    }
                }
                let input = staged.clone();
                let verified_staged = tokio::task::spawn_blocking(move || {
                    revalidate_staged_update_for_apply(&stage_root, &input)
                })
                .await
                .map_err(|e| format!("Failed to validate staged update: {e}"))??;

                let state = store.app_update.lock().await;
                if state.staged.as_ref() != Some(&staged) || state.cancel_download.is_some() {
                    return Err("Staged update changed during verification".into());
                }
                events.emit("host://app-update-apply", serde_json::json!({
                    "requestedAt": now_iso_utc(), "installMode": install_mode,
                    "stageDir": verified_staged["stageDir"], "assetPath": verified_staged["assetPath"],
                    "artifactKind": verified_staged["artifactKind"], "applyMode": verified_staged["applyMode"],
                    "assetName": verified_staged["assetName"], "staged": verified_staged, "releaseUrl": release_url,
                }));
                Ok(Value::Null)
            }
        });
    }

    // 59. app_update_discard_staged
    {
        let store = Arc::clone(store);
        router.register("app_update_discard_staged", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let mut guard = store.app_update.lock().await;
                if guard.cancel_download.is_some() { return Err("Cancel the download before discarding".into()); }
                let stage_dir = guard.stage_root.join("staged");
                if stage_dir.exists() {
                    tokio::fs::remove_dir_all(stage_dir).await.map_err(|e| format!("Cannot discard staged update: {e}"))?;
                }
                guard.verified_slot = None;
                guard.staged = None;
                let remote_newer = guard
                    .latest_release
                    .as_ref()
                    .and_then(|v| v.get("tagName").and_then(Value::as_str))
                    .is_some_and(|tag| guard.is_newer_tag(tag));
                guard.update_available = remote_newer;
                if guard.in_flight_tag.is_none() {
                    guard.download_phase = "idle".to_string();
                    guard.download_release_tag = None;
                    guard.downloaded_bytes = 0;
                    guard.total_bytes = None;
                    guard.percent = None;
                    guard.download_error = None;
                }
                Ok(guard.to_status_json())
            }
        });
    }

    // 60. get_prevent_sleep_enabled
    {
        let store = Arc::clone(store);
        router.register("get_prevent_sleep_enabled", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let enabled = store
                    .config_store
                    .get_path(Some("app.prevent_sleep"))
                    .await
                    .ok()
                    .and_then(|v| v.as_bool())
                    .unwrap_or_else(|| store.prevent_sleep.load(Ordering::Relaxed));
                Ok(Value::Bool(enabled))
            }
        });
    }

    // 61. set_prevent_sleep_enabled
    {
        let store = Arc::clone(store);
        router.register("set_prevent_sleep_enabled", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let enabled = param_bool(req, &["enabled"])
                    .ok_or_else(|| "Missing 'enabled' boolean parameter".to_string())?;
                store.prevent_sleep.store(enabled, Ordering::Relaxed);
                store
                    .config_store
                    .set_path("app.prevent_sleep", Value::Bool(enabled), &events)
                    .await?;
                events.emit(
                    "host://prevent-sleep-changed",
                    serde_json::json!({ "enabled": enabled }),
                );
                Ok(Value::Null)
            }
        });
    }

    // 62. hide_main_window_after_close_request
    {
        router.register(
            "hide_main_window_after_close_request",
            |_params, events| async move {
                events.emit(
                    "host://window-hide",
                    serde_json::json!({ "reason": "close_request_ack" }),
                );
                Ok(Value::Null)
            },
        );
    }

    // 63. show_main_window
    {
        router.register("show_main_window", |_params, events| async move {
            events.emit(
                "host://window-show",
                serde_json::json!({ "requestedAt": now_iso_utc() }),
            );
            Ok(Value::Null)
        });
    }

    // 64. get_startup_native_trace
    {
        let store = Arc::clone(store);
        router.register("get_startup_native_trace", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let elapsed = store.started_at.elapsed().as_millis().min(u64::MAX as u128) as u64;
                let mut guard = store.startup_events.lock().await;
                if guard.len() > MAX_STARTUP_EVENTS {
                    let drop_n = guard.len() - MAX_STARTUP_EVENTS;
                    guard.drain(..drop_n);
                }
                let mut events = guard.clone();
                drop(guard);
                events.push(StartupTraceEventDto {
                    trace_id: store.startup_trace_id.clone(),
                    phase: "snapshot_read".to_string(),
                    at_ms: elapsed,
                    since_process_start_ms: elapsed,
                    category: Some("daemon".to_string()),
                    step: Some("get_startup_native_trace".to_string()),
                    command: Some("get_startup_native_trace".to_string()),
                    target: None,
                    duration_ms: Some(0),
                });
                Ok(serde_json::json!({
                    "traceId": store.startup_trace_id,
                    "events": events,
                }))
            }
        });
    }

    // 65. get_clipboard_files
    {
        router.register("get_clipboard_files", |_params, _events| async move {
            let (files, is_cut) = tokio::task::spawn_blocking(read_windows_clipboard_files)
                .await
                .unwrap_or_default();
            Ok(serde_json::json!({
                "files": files,
                "isCut": is_cut,
                "is_cut": is_cut,
            }))
        });
    }

    // 66. get_clipboard_image
    {
        let store = Arc::clone(store);
        router.register("get_clipboard_image", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let guard = store.clipboard_image.lock().await;
                Ok(serde_json::json!({
                    "base64": guard.base64,
                    "mimeType": guard.mime_type,
                }))
            }
        });
    }

    // 67. write_clipboard_image
    {
        let store = Arc::clone(store);
        router.register("write_clipboard_image", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let (encoded, mime) = if let Some(arr) = params.as_array() {
                    let bytes: Vec<u8> = arr
                        .iter()
                        .filter_map(|v| v.as_u64().and_then(|n| u8::try_from(n).ok()))
                        .collect();
                    if bytes.is_empty() {
                        return Err("write_clipboard_image received an empty image".to_string());
                    }
                    (base64_encode(&bytes), "image/png".to_string())
                } else {
                    let req = unwrap_request(&params);
                    if let Some(b64) = param_str(req, &["base64", "dataBase64", "data_base64"]) {
                        let mime = param_str(req, &["mimeType", "mime_type"])
                            .unwrap_or("image/png")
                            .to_string();
                        (b64.to_string(), mime)
                    } else if let Some(arr) = req.get("bytes").and_then(Value::as_array) {
                        let bytes: Vec<u8> = arr
                            .iter()
                            .filter_map(|v| v.as_u64().and_then(|n| u8::try_from(n).ok()))
                            .collect();
                        if bytes.is_empty() {
                            return Err("write_clipboard_image received an empty image".to_string());
                        }
                        (base64_encode(&bytes), "image/png".to_string())
                    } else {
                        return Err(
                            "write_clipboard_image expects PNG bytes or base64 image data"
                                .to_string(),
                        );
                    }
                };

                {
                    let mut guard = store.clipboard_image.lock().await;
                    guard.base64 = Some(encoded.clone());
                    guard.mime_type = Some(mime.clone());
                }
                events.emit(
                    "host://clipboard-write-image",
                    serde_json::json!({ "base64": encoded, "mimeType": mime }),
                );
                Ok(Value::Null)
            }
        });
    }

    // 68. debug_devtools_available
    {
        router.register("debug_devtools_available", |_params, _events| async move {
            let env_enabled = std::env::var("FLINT_DEVTOOLS")
                .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
                .unwrap_or(false);
            Ok(Value::Bool(cfg!(debug_assertions) || env_enabled))
        });
    }

    // 69. debug_element_picked
    {
        let store = Arc::clone(store);
        router.register("debug_element_picked", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params).clone();
                *store.last_picked_element.lock().await = Some(req.clone());
                events.emit("devtools://element-picked", req);
                Ok(Value::Null)
            }
        });
    }

    // 70. debug_open_devtools
    {
        router.register("debug_open_devtools", |_params, events| async move {
            events.emit(
                "host://devtools-open",
                serde_json::json!({ "requestedAt": now_iso_utc() }),
            );
            Ok(Value::Null)
        });
    }

    // 71. debug_close_devtools
    {
        router.register("debug_close_devtools", |_params, events| async move {
            events.emit(
                "host://devtools-close",
                serde_json::json!({ "requestedAt": now_iso_utc() }),
            );
            Ok(Value::Null)
        });
    }

    // 72. html_preview_create
    {
        let store = Arc::clone(store);
        router.register("html_preview_create", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                require_local_html_preview(req)?;
                let scripts_allowed = req.get("allowScripts").and_then(Value::as_bool) == Some(true);
                let bundle = store.preview_bundle(req, scripts_allowed).await?;
                let entry_relative = bundle.entry_relative.clone();
                let session_id = Uuid::new_v4().simple().to_string();
                let token = Uuid::new_v4().simple().to_string();
                store
                    .html_previews
                    .lock()
                    .await
                    .insert(session_id.clone(), bundle);

                let encoded_path = entry_relative
                    .split('/')
                    .map(urlencoding::encode)
                    .collect::<Vec<_>>()
                    .join("/");
                let url = format!("flint-preview://{session_id}/{encoded_path}?previewToken={token}");
                Ok(serde_json::json!({
                    "url": url,
                    "sessionId": session_id,
                    "confinedPreview": true,
                    "scriptsAllowed": scripts_allowed,
                }))
            }
        });
    }

    // 73. html_preview_read_resource
    {
        let store = Arc::clone(store);
        router.register("html_preview_read_resource", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                require_local_html_preview(req)?;
                let session_id = param_str(req, &["sessionId", "session_id"]);
                let resource_path = param_str(req, &["resourcePath", "resource_path"]);
                let metadata_only = param_bool(req, &["metadataOnly", "metadata_only"]).unwrap_or(false);
                let offset = param_u64(req, &["offset"]).unwrap_or(0);

                let bundle = if let Some(sid) = session_id {
                    store.html_previews.lock().await.get(sid).cloned().ok_or("Unknown HTML preview session")?
                } else {
                    store.preview_bundle(req, false).await?
                };
                let relative = resource_path.unwrap_or(&bundle.entry_relative).to_owned();
                tokio::task::spawn_blocking(move || {
                    read_local_html_preview(&bundle, &relative, metadata_only, offset)
                })
                .await
                .map_err(|err| format!("HTML preview read task failed: {err}"))?
            }
        });
    }

    // 74. html_preview_release
    {
        let store = Arc::clone(store);
        router.register("html_preview_release", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let session_id = param_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?;
                store.html_previews.lock().await.remove(session_id);
                Ok(Value::Null)
            }
        });
    }

    // 75. list_character_packs
    {
        let store = Arc::clone(store);
        router.register("list_character_packs", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let base_dir = store.base_dir.clone();
                let packs = tokio::task::spawn_blocking(move || list_character_packs_sync(&base_dir))
                    .await
                    .map_err(|e| format!("List character packs task failed: {e}"))?;
                Ok(Value::Array(packs))
            }
        });
    }

    // 76. import_character_pack
    {
        let store = Arc::clone(store);
        router.register("import_character_pack", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let path = param_str(req, &["path"])
                    .ok_or_else(|| "Missing 'path' parameter".to_string())?;
                let source = PathBuf::from(path);
                let base_dir = store.base_dir.clone();
                tokio::task::spawn_blocking(move || import_character_pack_sync(&base_dir, &source))
                    .await
                    .map_err(|e| format!("Import character pack task failed: {e}"))?
            }
        });
    }

    // 77. delete_character_pack
    {
        let store = Arc::clone(store);
        router.register("delete_character_pack", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let package_path = param_str(req, &["packagePath", "package_path", "path"])
                    .ok_or_else(|| "Missing 'packagePath' parameter".to_string())?;
                let base_dir = store.base_dir.clone();
                let target = PathBuf::from(package_path);
                tokio::task::spawn_blocking(move || -> Result<(), String> {
                    let canonical = ensure_within_character_packs(&base_dir, &target)?;
                    if canonical.is_dir() {
                        fs::remove_dir_all(&canonical)
                            .map_err(|e| format!("Failed to delete character pack directory: {e}"))?;
                    } else {
                        fs::remove_file(&canonical)
                            .map_err(|e| format!("Failed to delete character pack file: {e}"))?;
                    }
                    Ok(())
                })
                .await
                .map_err(|e| format!("Delete character pack task failed: {e}"))??;
                Ok(Value::Null)
            }
        });
    }

    // 78. load_character_pack_asset
    {
        let store = Arc::clone(store);
        router.register("load_character_pack_asset", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let package_path = param_str(req, &["packagePath", "package_path"])
                    .ok_or_else(|| "Missing 'packagePath' parameter".to_string())?;
                let relative_path = param_str(req, &["relativePath", "relative_path"])
                    .ok_or_else(|| "Missing 'relativePath' parameter".to_string())?
                    .to_string();
                let base_dir = store.base_dir.clone();
                let pkg = PathBuf::from(package_path);
                let bytes = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
                    let canonical_pkg = ensure_within_character_packs(&base_dir, &pkg)?;
                    let asset_path = safe_relative_join(&canonical_pkg, &relative_path)?;
                    fs::read(&asset_path).map_err(|e| {
                        format!(
                            "Failed to read character pack asset '{}': {e}",
                            asset_path.display()
                        )
                    })
                })
                .await
                .map_err(|e| format!("Load character pack asset task failed: {e}"))??;
                serde_json::to_value(bytes)
                    .map_err(|e| format!("Failed to serialize character pack asset bytes: {e}"))
            }
        });
    }

    // 79. frontend_update_candidate_ready
    {
        let store = Arc::clone(store);
        router.register("frontend_update_candidate_ready", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let tx_id = param_str(req, &["transactionId", "transaction_id"])
                    .ok_or_else(|| "Missing 'transactionId' parameter".to_string())?
                    .to_string();
                let tx = FrontendUpdateTx {
                    transaction_id: tx_id.clone(),
                    status: "ready".to_string(),
                    confirmed: false,
                    rolled_back: false,
                    error: None,
                    updated_at: now_iso_utc(),
                };
                store
                    .frontend_updates
                    .lock()
                    .await
                    .insert(tx_id, tx.clone());
                let val = serde_json::to_value(tx)
                    .map_err(|e| format!("Failed to serialize frontend update state: {e}"))?;
                events.emit("frontend-update://ready", val.clone());
                Ok(val)
            }
        });
    }

    // 80. frontend_update_candidate_failed
    {
        let store = Arc::clone(store);
        router.register("frontend_update_candidate_failed", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let tx_id = param_str(req, &["transactionId", "transaction_id"])
                    .ok_or_else(|| "Missing 'transactionId' parameter".to_string())?
                    .to_string();
                let message = param_str(req, &["message", "error"])
                    .unwrap_or("Frontend candidate failed")
                    .to_string();
                let tx = FrontendUpdateTx {
                    transaction_id: tx_id.clone(),
                    status: "failed".to_string(),
                    confirmed: false,
                    rolled_back: true,
                    error: Some(message),
                    updated_at: now_iso_utc(),
                };
                store
                    .frontend_updates
                    .lock()
                    .await
                    .insert(tx_id, tx.clone());
                let val = serde_json::to_value(tx)
                    .map_err(|e| format!("Failed to serialize frontend update state: {e}"))?;
                events.emit("frontend-update://failed", val.clone());
                Ok(val)
            }
        });
    }

    // 81. get_frontend_update_status
    {
        let store = Arc::clone(store);
        router.register("get_frontend_update_status", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let tx_id = param_str(req, &["transactionId", "transaction_id"])
                    .ok_or_else(|| "Missing 'transactionId' parameter".to_string())?;
                let guard = store.frontend_updates.lock().await;
                let tx = guard.get(tx_id).cloned().unwrap_or_else(|| FrontendUpdateTx {
                    transaction_id: tx_id.to_string(),
                    status: "unknown".to_string(),
                    confirmed: false,
                    rolled_back: false,
                    error: None,
                    updated_at: now_iso_utc(),
                });
                serde_json::to_value(tx)
                    .map_err(|e| format!("Failed to serialize frontend update status: {e}"))
            }
        });
    }

    // 82. confirm_frontend_update
    {
        let store = Arc::clone(store);
        router.register("confirm_frontend_update", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let tx_id = param_str(req, &["transactionId", "transaction_id"])
                    .ok_or_else(|| "Missing 'transactionId' parameter".to_string())?
                    .to_string();
                let tx = FrontendUpdateTx {
                    transaction_id: tx_id.clone(),
                    status: "confirmed".to_string(),
                    confirmed: true,
                    rolled_back: false,
                    error: None,
                    updated_at: now_iso_utc(),
                };
                store
                    .frontend_updates
                    .lock()
                    .await
                    .insert(tx_id, tx.clone());
                let val = serde_json::to_value(tx)
                    .map_err(|e| format!("Failed to serialize frontend update confirm: {e}"))?;
                events.emit("frontend-update://confirmed", val.clone());
                Ok(val)
            }
        });
    }

    // 83. rollback_frontend_update
    {
        let store = Arc::clone(store);
        router.register("rollback_frontend_update", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let tx_id = param_str(req, &["transactionId", "transaction_id"])
                    .ok_or_else(|| "Missing 'transactionId' parameter".to_string())?
                    .to_string();
                let tx = FrontendUpdateTx {
                    transaction_id: tx_id.clone(),
                    status: "rolled_back".to_string(),
                    confirmed: false,
                    rolled_back: true,
                    error: None,
                    updated_at: now_iso_utc(),
                };
                store
                    .frontend_updates
                    .lock()
                    .await
                    .insert(tx_id, tx.clone());
                let val = serde_json::to_value(tx)
                    .map_err(|e| format!("Failed to serialize frontend update rollback: {e}"))?;
                events.emit("frontend-update://rolled-back", val.clone());
                Ok(val)
            }
        });
    }

    // 84. mark_openbitfun_control_surface_ready
    {
        let store = Arc::clone(store);
        router.register(
            "mark_openbitfun_control_surface_ready",
            move |params, _events| {
                let store = Arc::clone(&store);
                async move {
                    let req = unwrap_request(&params);
                    let api_ver =
                        param_u64(req, &["creationApiVersion", "creation_api_version"])
                            .unwrap_or(0);
                    let mut guard = store.control_host.lock().await;
                    guard.surface_ready = true;
                    guard.creation_api_version = api_ver;
                    Ok(Value::Null)
                }
            },
        );
    }

    // 85. mark_openbitfun_control_surface_unready
    {
        let store = Arc::clone(store);
        router.register(
            "mark_openbitfun_control_surface_unready",
            move |_params, _events| {
                let store = Arc::clone(&store);
                async move {
                    let mut guard = store.control_host.lock().await;
                    guard.pending_control.clear();
                    guard.surface_ready = false;
                    guard.creation_api_version = 0;
                    Ok(Value::Null)
                }
            },
        );
    }

    // 86. product_control_invoke
    {
        let store = Arc::clone(store);
        router.register("product_control_invoke", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let action = param_str(req, &["action"])
                    .ok_or_else(|| "Missing 'action' parameter".to_string())?;
                let catalog = product_control_catalog_items();
                let digest = sha256_hex(
                    serde_json::to_string(&catalog)
                        .unwrap_or_default()
                        .as_bytes(),
                );

                match action {
                    "list" | "search" => {
                        let query = param_str(req, &["query"])
                            .map(str::to_ascii_lowercase)
                            .unwrap_or_default();
                        let cursor = param_u64(req, &["cursor"]).unwrap_or(0) as usize;
                        let limit = param_u64(req, &["limit"]).unwrap_or(50) as usize;
                        let filtered: Vec<Value> = catalog
                            .into_iter()
                            .filter(|item| {
                                query.is_empty()
                                    || item.to_string().to_ascii_lowercase().contains(&query)
                            })
                            .collect();
                        let total_count = filtered.len();
                        let page: Vec<Value> =
                            filtered.into_iter().skip(cursor).take(limit).collect();
                        let next_cursor = if cursor + page.len() < total_count {
                            Some(cursor + page.len())
                        } else {
                            None
                        };
                        Ok(serde_json::json!({
                            "items": page,
                            "catalogDigest": digest,
                            "cursor": cursor,
                            "nextCursor": next_cursor,
                            "totalCount": total_count,
                        }))
                    }
                    "get" => {
                        let capability_id = param_str(req, &["capabilityId", "capability_id"])
                            .ok_or_else(|| "Missing 'capabilityId' parameter".to_string())?;
                        let mut current_values = Map::new();
                        if let Some(entry) = catalog.iter().find(|item| {
                            item.get("capabilityId").and_then(Value::as_str) == Some(capability_id)
                        }) {
                            if let Some(opts) = entry.get("options").and_then(Value::as_array) {
                                for opt in opts {
                                    if let (Some(opt_id), Some(cfg_path)) = (
                                        opt.get("optionId").and_then(Value::as_str),
                                        opt.get("configPath").and_then(Value::as_str),
                                    ) {
                                        let value = store
                                            .config_store
                                            .get_path(Some(cfg_path))
                                            .await
                                            .ok()
                                            .or_else(|| opt.get("defaultValue").cloned());
                                        if let Some(value) = value {
                                            current_values.insert(opt_id.to_string(), value);
                                        }
                                    }
                                }
                            }
                        }
                        let rev = PRODUCT_CONTROL_REV.load(Ordering::Relaxed);
                        Ok(serde_json::json!({
                            "catalogDigest": digest,
                            "revision": rev,
                            "currentOptionValues": Value::Object(current_values),
                            "controlAvailability": {
                                "status": "available",
                                "adapter": "daemon",
                                "readBack": true,
                            },
                        }))
                    }
                    "configure" => {
                        let capability_id = param_str(req, &["capabilityId", "capability_id"])
                            .ok_or_else(|| "Missing 'capabilityId' parameter".to_string())?;
                        let option_id = param_str(req, &["optionId", "option_id"])
                            .ok_or_else(|| "Missing 'optionId' parameter".to_string())?;
                        let value = req
                            .get("value")
                            .cloned()
                            .ok_or_else(|| "Missing 'value' parameter".to_string())?;
                        let cfg_path =
                            product_control_option_config_path(capability_id, option_id);
                        if matches!(cfg_path.as_str(), "app.prevent_sleep" | "system.launch_at_login")
                            && !value.is_boolean()
                        {
                            return Err(format!("Option '{option_id}' requires a boolean value"));
                        }
                        store
                            .config_store
                            .set_path(&cfg_path, value.clone(), &events)
                            .await?;
                        if cfg_path == "app.prevent_sleep" {
                            if let Some(flag) = value.as_bool() {
                                store.prevent_sleep.store(flag, Ordering::Relaxed);
                            }
                        }
                        let rev = PRODUCT_CONTROL_REV.fetch_add(1, Ordering::Relaxed) + 1;
                        Ok(serde_json::json!({
                            "catalogDigest": digest,
                            "capabilityId": capability_id,
                            "optionId": option_id,
                            "revision": rev,
                            "effectiveValue": value,
                            "changedPaths": [cfg_path],
                            "readBack": true,
                        }))
                    }
                    "execute" | "open" => {
                        let capability_id = param_str(req, &["capabilityId", "capability_id"])
                            .ok_or_else(|| "Missing 'capabilityId' parameter".to_string())?;
                        let operation_id = param_str(req, &["operationId", "operation_id"]);
                        let item_id = param_str(req, &["itemId", "item_id"]);
                        let id = Uuid::new_v4().to_string();
                        let (send, reply) = tokio::sync::oneshot::channel();
                        {
                            let mut host = store.control_host.lock().await;
                            if !host.surface_ready { return Err("Product control surface is unavailable".into()); }
                            host.pending_control.retain(|_, tx| !tx.is_closed());
                            if host.pending_control.len() >= MAX_CONTROL_RESULTS {
                                return Err("Too many pending presentation requests".into());
                            }
                            host.pending_control.insert(id.clone(), send);
                            events.emit("agentic://openbitfun-control-request", serde_json::json!({
                                "requestId": id, "action": action, "capabilityId": capability_id,
                                "operationId": operation_id, "itemId": item_id, "arguments": req.get("arguments"),
                            }));
                        }
                        let result = tokio::time::timeout(Duration::from_secs(20), reply).await;
                        store.control_host.lock().await.pending_control.remove(&id);
                        result.map_err(|_| "Timed out waiting for product control presentation")?
                            .map_err(|_| "Product control surface detached")?
                    }
                    other => Err(format!("Unsupported product_control_invoke action: '{other}'")),
                }
            }
        });
    }

    // 87. report_openbitfun_control_result
    {
        let store = Arc::clone(store);
        router.register("report_openbitfun_control_result", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let request_id = param_str(req, &["requestId", "request_id"])
                    .ok_or_else(|| "Missing 'requestId' parameter".to_string())?
                    .to_string();
                let success = req["success"].as_bool().ok_or("Missing success flag")?;
                let result = if success { Ok(req["result"].clone()) } else {
                    Err(req["error"].as_str().unwrap_or("Presentation request failed").to_owned())
                };
                let mut host = store.control_host.lock().await;
                host.pending_control.remove(&request_id)
                    .ok_or("Product control request is no longer pending")?
                    .send(result).map_err(|_| "Presentation caller disconnected")?;
                host.last_control_results.insert(request_id, req.clone());
                Ok(Value::Null)
            }
        });
    }

    // 88. report_ide_control_result
    {
        let store = Arc::clone(store);
        router.register("report_ide_control_result", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let request_id = param_str(req, &["requestId", "request_id"])
                    .ok_or_else(|| "Missing 'requestId' parameter".to_string())?
                    .to_string();
                store
                    .control_host
                    .lock()
                    .await
                    .last_ide_results
                    .insert(request_id, req.clone());
                Ok(Value::Null)
            }
        });
    }

    // 89. desktop_external_control
    {
        let store = Arc::clone(store);
        router.register("desktop_external_control", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let operation = param_str(req, &["operation"]).unwrap_or("status");
                let mut issued_token: Option<String> = None;

                let mut current = store.external_control.lock().await;
                let mut guard = current.clone();
                    match operation {
                        "status" => {}
                        "setEnabled" => {
                            if let Some(enabled) = param_bool(req, &["enabled"]) {
                                guard.enabled = enabled;
                            }
                            if let Some(port) = param_u64(req, &["port"]) {
                                if !(1024..=65535).contains(&port) { return Err("Invalid listener port".into()); }
                                guard.port = port as u16;
                            }
                        }
                        "issue" => {
                            let name = param_str(req, &["name"])
                                .ok_or_else(|| "Missing 'name' parameter".to_string())?
                                .to_string();
                            let workspace_ids =
                                param_string_vec(req, &["workspaceIds", "workspace_ids"])
                                    .unwrap_or_default();
                            let origin = param_str(req, &["origin"]).map(str::to_string);
                            let grant_id = format!("grant-{}", Uuid::new_v4().simple());
                            let token = format!(
                                "flint_ext_{}{}",
                                Uuid::new_v4().simple(),
                                Uuid::new_v4().simple()
                            );
                            guard.grants.push(ExternalControlGrant {
                                id: grant_id,
                                name,
                                workspace_ids,
                                token_hash: Some(sha256_hex(token.as_bytes())),
                                origin,
                            });
                            issued_token = Some(token);
                        }
                        "revoke" => {
                            let id = param_str(req, &["id"])
                                .ok_or_else(|| "Missing 'id' parameter".to_string())?;
                            guard.grants.retain(|g| g.id != id);
                        }
                        other => {
                            return Err(format!(
                                "Unsupported desktop_external_control operation: '{other}'"
                            ));
                        }
                    }

                if operation != "status" {
                    let value = serde_json::to_value(&guard).map_err(|e| e.to_string())?;
                    atomic_write_json(&store.external_control_path(), &value)?;
                    *current = guard.clone();
                }
                let mut listener = store.listener.lock().await;
                listener.reconcile(&store, &guard, operation == "setEnabled").await;
                let listening = listener.listening();
                let error = listener.error.clone();
                drop(listener);
                drop(current);
                let opened = store.workspace_store.get_opened().await;
                let workspaces: Vec<Value> = opened
                    .into_iter()
                    .map(|ws| serde_json::json!({ "id": ws.id, "name": ws.name }))
                    .collect();
                Ok(serde_json::json!({
                    "enabled": guard.enabled, "listening": listening, "error": error,
                    "port": guard.port, "endpoint": format!("http://127.0.0.1:{}/v1", guard.port),
                    "token": issued_token,
                    "grants": guard.grants.iter().map(|g| serde_json::json!({
                        "id":g.id, "name":g.name, "workspaceIds":g.workspace_ids, "origin":g.origin
                    })).collect::<Vec<_>>(),
                    "workspaces": workspaces,
                }))
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    static TEST_SEQ: AtomicUsize = AtomicUsize::new(0);

    fn fresh_test_dir(label: &str) -> PathBuf {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "flint-daemon-rpc-infra-ext-{label}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn build_test_harness(label: &str) -> (PathBuf, Arc<InfraExtStore>, DaemonRouter, DaemonEventBus) {
        let base = fresh_test_dir(label);
        let config_store = Arc::new(ConfigStore::new(base.join("config").join("app.json")));
        let workspace_store = Arc::new(WorkspaceStore::new(base.join("workspaces.json")));
        let store = Arc::new(InfraExtStore::new(
            base.clone(),
            config_store,
            workspace_store,
            "1.0.12-test",
        ));
        let mut router = DaemonRouter::new();
        register_infra_ext_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(64);
        (base, store, router, events)
    }

    #[tokio::test]
    async fn external_listener_reports_bind_failure_authorizes_reads_and_releases_port() {
        let (base, _store, router, bus) = build_test_harness("external-listener");
        let busy = tokio::net::TcpListener::bind(("127.0.0.1",0)).await.unwrap();
        let addr = busy.local_addr().unwrap();
        let call = |req| router.dispatch("desktop_external_control", serde_json::json!({"request":req}), bus.clone());
        let enable = serde_json::json!({"operation":"setEnabled","enabled":true,"port":addr.port()});
        let snapshot = call(enable.clone()).await.result.unwrap();
        assert_eq!(snapshot["listening"],false);
        assert!(snapshot["error"].as_str().unwrap().contains("Cannot listen"));
        assert_eq!(snapshot["endpoint"],format!("http://{addr}/v1"));
        assert_eq!(call(serde_json::json!({})).await.result.unwrap()["listening"],false);
        drop(busy);
        let mut ready = call(enable.clone()).await.result.unwrap();
        let mut active_addr = addr;
        for _ in 0..4 {
            if ready["listening"] == true {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            ready = call(enable.clone()).await.result.unwrap();
        }
        if ready["listening"] != true {
            // Under heavy parallel test runs another test may claim the just-released ephemeral port.
            let fresh = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            active_addr = fresh.local_addr().unwrap();
            drop(fresh);
            ready = call(serde_json::json!({"operation":"setEnabled","enabled":true,"port":active_addr.port()}))
                .await
                .result
                .unwrap();
        }
        assert_eq!(ready["listening"],true);
        let grant = call(serde_json::json!({"operation":"issue","name":"test","workspaceIds":[]})).await.result.unwrap();
        let token = grant["token"].as_str().unwrap();
        let url = format!("http://{active_addr}/v1/workspaces");
        ensure_updater_tls_provider();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        assert_eq!(client.get(&url).send().await.unwrap().status().as_u16(),401);
        let read = client.get(&url).bearer_auth(token).send().await.unwrap();
        assert_eq!(read.status().as_u16(),200);
        assert_eq!(read.json::<Value>().await.unwrap()["workspaces"],serde_json::json!([]));
        call(serde_json::json!({"operation":"revoke","id":grant["grants"][0]["id"]})).await.result.unwrap();
        assert_eq!(client.get(&url).bearer_auth(token).send().await.unwrap().status().as_u16(),401);
        assert_eq!(call(serde_json::json!({"operation":"setEnabled","enabled":false})).await.result.unwrap()["listening"],false);
        assert!(client.get(&url).send().await.is_err());
        drop(client);
        let mut rebound = false;
        for _ in 0..8 {
            if tokio::net::TcpListener::bind(active_addr).await.is_ok() {
                rebound = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        assert!(
            rebound || tokio::net::TcpStream::connect(active_addr).await.is_err(),
            "disabled external listener must release {active_addr}"
        );
        let _ = fs::remove_dir_all(base);
    }

    #[tokio::test]
    async fn product_control_correlates_success_renderer_error_detach_and_timeout() {
        let (base, store, router, bus) = build_test_harness("product-presentation");
        let call = |cmd: &'static str, req| router.dispatch(cmd,serde_json::json!({"request":req}),bus.clone());
        let invoke = || call("product_control_invoke", serde_json::json!({"action":"open","capabilityId":"settings"}));
        let mut rx = bus.subscribe();
        assert!(invoke().await.error.is_some());
        call("mark_openbitfun_control_surface_ready",serde_json::json!({})).await.result.unwrap();
        for success in [true,false] {
            let (outcome,id) = tokio::join!(invoke(), async {
                let e = tokio::time::timeout(Duration::from_secs(2),rx.recv()).await.unwrap().unwrap();
                assert_eq!(e.event,"agentic://openbitfun-control-request");
                assert_eq!(e.payload["capabilityId"],"settings");
                let id = e.payload["requestId"].as_str().unwrap().to_owned();
                Uuid::parse_str(&id).unwrap();
                assert!(call("report_openbitfun_control_result",serde_json::json!({"requestId":"unrelated","success":true})).await.error.is_some());
                call("report_openbitfun_control_result",serde_json::json!({"requestId":id,"success":success,
                    "result":{"opened":"settings"},"error":"renderer declined"})).await.result.unwrap();
                id
            });
            if success {assert_eq!(outcome.result.unwrap()["opened"],"settings");}
            else {assert_eq!(outcome.error.unwrap().message,"renderer declined");}
            assert!(call("report_openbitfun_control_result",serde_json::json!({"requestId":id,"success":true})).await.error.is_some());
        }
        let (outcome,()) = tokio::join!(invoke(), async {
            rx.recv().await.unwrap();
            call("mark_openbitfun_control_surface_unready",serde_json::json!({})).await.result.unwrap();
        });
        assert!(outcome.error.unwrap().message.contains("detached"));
        call("mark_openbitfun_control_surface_ready",serde_json::json!({})).await.result.unwrap();
        assert!(invoke().await.error.unwrap().message.contains("Timed out"));
        assert!(store.control_host.lock().await.pending_control.is_empty());
        let _ = fs::remove_dir_all(base);
    }

    #[tokio::test]
    async fn stream_search_regex_switch_matches_literal_and_regex_for_both_kinds() {
        let (base, _store, router, bus) = build_test_harness("regex-switch");
        let root = base.join("workspace");
        fs::create_dir_all(&root).unwrap();
        for name in ["a.b","axb"] { fs::write(root.join(name), name).unwrap(); }
        let mut rx = bus.subscribe();
        for name in ["start_search_filenames_stream","start_search_file_contents_stream"] {
            for (regex, expected) in [(false,1u64),(true,2)] {
                let args = serde_json::json!({"rootPath":root,"pattern":"a.b","searchId":"switch","useRegex":regex});
                let remote = router.dispatch(name,serde_json::json!({"connectionId":"offline","request":args}),bus.clone()).await;
                assert!(remote.error.is_some());
                router.dispatch(name,serde_json::json!({"request":args}),bus.clone()).await.result.unwrap();
                tokio::time::timeout(Duration::from_secs(3),async {
                    loop {
                        let e=rx.recv().await.unwrap();
                        if e.event == FILE_SEARCH_COMPLETE_EVENT {
                            assert_eq!(e.payload["totalResults"],expected,"{name} regex={regex}: {}",e.payload);
                            break;
                        }
                    }
                }).await.unwrap();
            }
        }
        let _ = fs::remove_dir_all(base);
    }

    async fn wait_for_update(store: &InfraExtStore, receipt: &Value) -> Value {
        let task = receipt["download"]["taskId"].as_str().expect("task receipt");
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let state = store.app_update.lock().await;
                assert_eq!(state.download_task_id.as_deref(), Some(task));
                if state.cancel_download.is_none() { return state.to_status_json(); }
                drop(state);
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }).await.expect("download did not terminate")
    }

    const PREVIEW_TAG: &str = "v1.0.12-preview.20261210-1";
    const SETUP_EXE: &str = "Flint-Electron-win-x64-1.0.12-preview.20261210-1-setup.exe";
    const PORTABLE_EXE: &str = "Flint-Electron-win-x64-1.0.12-preview.20261210-1-portable.exe";
    const TAURI_ZIP: &str = "Flint-Preview-win-x64-20261210-1.zip";

    fn preview_assets(names: &[&str]) -> Vec<GitHubReleaseDto> {
        let page = format!("https://github.com/{DEFAULT_APP_UPDATE_REPO}/releases");
        let assets: Vec<_> = names.iter().map(|name| serde_json::json!({
            "name": name, "size": 128, "browser_download_url": format!("{page}/download/{PREVIEW_TAG}/{name}")
        })).collect();
        serde_json::from_value(serde_json::json!([{
            "tag_name": PREVIEW_TAG, "prerelease": true, "html_url": format!("{page}/tag/{PREVIEW_TAG}"),
            "assets": assets
        }])).unwrap()
    }

    #[test]
    fn builder_architecture_and_platform_contract() {
        for (name, os, arch) in [
            ("Flint-1.0.12-x64-setup.exe", "windows", "x86_64"),
            ("Flint-1.0.12-x64-portable.exe", "windows", "x64"),
            ("Flint-1.0.12-arm64.dmg", "macos", "aarch64"),
            ("Flint-1.2.0-preview.20261221-1-mac-arm64.dmg", "macos", "aarch64"),
            ("Flint-1.2.0-preview.20261221-1-mac-arm64.zip", "macos", "aarch64"),
            ("Flint-1.2.0-preview.20261221-1-mac-x64.dmg", "macos", "x86_64"),
            ("Flint-1.2.0-preview.20261221-1-mac-x64.zip", "macos", "x86_64"),
            ("Flint-1.0.12-x64.AppImage", "linux", "x64"),
        ] {
            assert!(score_electron_release_asset(name, os, arch, false).is_some());
            for wrong in ["unknown", if arch == "aarch64" { "x64" } else { "aarch64" }] {
                assert!(score_electron_release_asset(name, os, wrong, false).is_none());
            }
        }

        let mac_release = select_electron_platform_release(
            preview_assets(&[
                "Flint-1.2.0-preview.20261221-1-mac-arm64.dmg",
                "Flint-1.2.0-preview.20261221-1-mac-x64.dmg",
                "Flint-macOS-SHA256SUMS.txt",
            ]),
            "macos",
            "aarch64",
            None,
            false,
        )
        .expect("macOS arm64 preview release should be selected");
        assert_eq!(mac_release.asset_name, "Flint-1.2.0-preview.20261221-1-mac-arm64.dmg");
        assert!(
            mac_release
                .checksums_url
                .as_deref()
                .is_some_and(|u| u.ends_with("/Flint-macOS-SHA256SUMS.txt")),
            "expected macOS checksum manifest URL, got {:?}",
            mac_release.checksums_url
        );
        let checksum_candidates = build_checksum_candidates(&mac_release, Some("https://leiyuyun.com/dl"));
        assert!(
            checksum_candidates
                .iter()
                .any(|u| u.ends_with("/Flint-macOS-SHA256SUMS.txt") && u.starts_with("https://leiyuyun.com/dl/")),
            "mirror checksum URL should preserve Flint-macOS-SHA256SUMS.txt: {:?}",
            checksum_candidates
        );

        let mac_zip_release = select_electron_platform_release(
            preview_assets(&[
                "Flint-1.2.0-preview.20261221-1-mac-arm64.dmg",
                "Flint-1.2.0-preview.20261221-1-mac-arm64.zip",
                "Flint-macOS-SHA256SUMS.txt",
            ]),
            "macos",
            "aarch64",
            None,
            false,
        )
        .expect("macOS arm64 release should prefer .zip when both .zip and .dmg exist");
        assert_eq!(mac_zip_release.asset_name, "Flint-1.2.0-preview.20261221-1-mac-arm64.zip");
    }

    #[test]
    fn electron_preview_windows_dual_and_mixed_track_fixtures() {
        for names in [
            vec![PORTABLE_EXE, SETUP_EXE, "SHA256SUMS.txt"],
            vec![TAURI_ZIP, SETUP_EXE, PORTABLE_EXE, "SHA256SUMS.txt"],
        ] {
            for (portable, expected, alternative, action) in [
                (false, SETUP_EXE, PORTABLE_EXE, "launch-installer"),
                (true, PORTABLE_EXE, SETUP_EXE, "reveal-package"),
            ] {
                let release = select_electron_platform_release(
                    preview_assets(&names),
                    "windows",
                    "x86_64",
                    Some(PREVIEW_TAG),
                    portable,
                )
                .unwrap();
                assert!(release.prerelease);
                assert_eq!(release.tag_name, PREVIEW_TAG);
                assert!(is_remote_release_newer(
                    Some("v1.0.12-preview.20261209-2"),
                    &release.tag_name
                ));
                assert_eq!(release.asset_name, expected);
                assert_eq!(release.alternative_asset_names, [alternative]);
                assert!(release.asset_url.ends_with(expected));
                assert!(release.html_url.ends_with(PREVIEW_TAG));
                assert!(release.checksums_url.unwrap().ends_with("/SHA256SUMS.txt"));
                assert_eq!(classify_update_artifact(&release.asset_name).1, action);
            }
        }
    }

    #[test]
    fn electron_preview_does_not_treat_a_legacy_zip_or_another_arch_as_an_installer() {
        let wrong_arch = "Flint-Electron-win-arm64-1.0.12-setup.exe";
        let names = [wrong_arch, TAURI_ZIP, "SHA256SUMS.txt"];
        assert!(select_electron_platform_release(
            preview_assets(&names),
            "windows",
            "x86_64",
            None,
            false
        )
        .is_none());
        let release = select_electron_platform_release(
            preview_assets(&[wrong_arch, PORTABLE_EXE]),
            "windows",
            "x86_64",
            None,
            false,
        )
        .unwrap();
        assert_eq!(release.asset_name, PORTABLE_EXE);
        assert!(select_electron_platform_release(
            preview_assets(&[SETUP_EXE]),
            "windows",
            "x86_64",
            None,
            true
        )
        .is_none());
    }

    #[test]
    fn electron_preview_version_uses_a_real_tag_or_requires_manual_comparison() {
        let base = fresh_test_dir("preview-without-release-tag");
        let install = base.join("electron-app");
        fs::create_dir(&install).unwrap();
        let state = AppUpdateRuntimeState::new("1.0.12", install.display().to_string(), &base);
        assert!(state.installed_release_tag.is_none());
        assert!(
            !state.is_newer_tag(PREVIEW_TAG),
            "an untagged same-base preview needs manual comparison"
        );
        assert!(state.is_newer_tag("v1.0.13"));
        assert!(!state.is_newer_tag("untagged"));
        let previous_tag = "v1.0.12-preview.20261209-2";
        let metadata = serde_json::json!({"releaseTag": previous_tag, "installMode":"portable"});
        fs::write(
            base.join("active-runtime.json"),
            format!("\u{feff}{metadata}"),
        )
        .unwrap();
        let tagged = AppUpdateRuntimeState::new("1.0.12", install.display().to_string(), &base);
        assert_eq!(tagged.installed_release_tag.as_deref(), Some(previous_tag));
        assert_eq!(tagged.install_mode.as_deref(), Some("portable"));
        assert!(tagged.is_newer_tag(PREVIEW_TAG));
        assert!(!tagged.is_newer_tag(previous_tag));
        fs::remove_dir_all(base).unwrap();
    }

    #[tokio::test]
    async fn global_config_health_reads_disk_and_preserves_the_boolean_contract() {
        let (base, store, router, events) = build_test_harness("config-health");
        let path = store.config_store.path();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let check = |params| router.dispatch("get_global_config_health", params, events.clone());
        let details = || check(serde_json::json!({"request": {"includeDiagnostics": true}}));
        assert_eq!(
            details().await.result.unwrap()["diagnostics"][0]["code"],
            "missing_file"
        );
        assert!(!path.exists());

        let valid = serde_json::to_value(openbitfun_core::service::config::GlobalConfig::default())
            .unwrap();
        fs::write(path, serde_json::to_vec(&valid).unwrap()).unwrap();
        assert_eq!(check(Value::Null).await.result.unwrap(), true);
        let report = details().await.result.unwrap();
        assert_eq!(report["healthy"], true);
        assert_eq!(report["diagnostics"], serde_json::json!([]));

        let mut wrong_version = valid.clone();
        wrong_version["schema_version"] = 0.into();
        let mut invalid = valid;
        invalid["app"] = Value::String("do-not-echo-this-value".into());
        for (bytes, code) in [
            (b"{".to_vec(), "invalid_json"),
            (b"[]".to_vec(), "invalid_schema"),
            (
                serde_json::to_vec(&wrong_version).unwrap(),
                "invalid_schema",
            ),
            (serde_json::to_vec(&invalid).unwrap(), "invalid_schema"),
        ] {
            fs::write(path, &bytes).unwrap();
            assert_eq!(check(Value::Null).await.result.unwrap(), false);
            let report = details().await.result.unwrap();
            assert_eq!(report["healthy"], false);
            assert_eq!(report["diagnostics"][0]["code"], code);
            assert!(!report.to_string().contains("do-not-echo-this-value"));
            assert_eq!(
                fs::read(path).unwrap(),
                bytes,
                "diagnostics must not repair the file"
            );
        }
        fs::remove_file(path).unwrap();
        fs::create_dir(path).unwrap();
        assert_eq!(
            details().await.result.unwrap()["diagnostics"][0]["code"],
            "unreadable_file"
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn sha256_and_base64_match_standard_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            editor_sync_sha256_hex(b"\xEF\xBB\xBFhello\r\nworld\r\n"),
            editor_sync_sha256_hex(b"hello\nworld\n")
        );

        let encoded = base64_encode(b"Flint Daemon 2026!");
        assert_eq!(base64_decode(&encoded).unwrap(), b"Flint Daemon 2026!");
    }

    #[tokio::test]
    async fn application_general_boolean_options_default_and_persist() {
        let (base, store, router, events) = build_test_harness("product-control-general");
        let inspect = || router.dispatch(
            "product_control_invoke",
            serde_json::json!({"request": {
                "action": "get", "capabilityId": "setting.application.general"
            }}),
            events.clone(),
        );
        let initial = inspect().await.result.unwrap();
        for (option, path) in [
            ("prevent-sleep", "app.prevent_sleep"),
            ("launch-at-login", "system.launch_at_login"),
        ] {
            assert_eq!(initial["currentOptionValues"][option], false);
            let configure = |value| router.dispatch(
                "product_control_invoke",
                serde_json::json!({"request": {
                    "action": "configure", "capabilityId": "setting.application.general",
                    "optionId": option, "value": value
                }}),
                events.clone(),
            );
            assert!(configure(Value::String("true".into())).await.error.is_some());
            let outcome = configure(Value::Bool(true)).await.result.unwrap();
            assert_eq!(outcome["changedPaths"][0], path);
            assert_eq!(store.config_store.get_path(Some(path)).await.unwrap(), true);
            assert_eq!(inspect().await.result.unwrap()["currentOptionValues"][option], true);
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn registers_all_89_expected_commands_without_duplicates() {
        let (base, _store, router, _events) = build_test_harness("registry");
        let registered = router.registered_commands();
        let expected = [
            "get_workspace_icon",
            "set_workspace_icon",
            "workspace_file_upload",
            "reset_workspace_persona_files",
            "remove_recent_workspace",
            "open_remote_workspace",
            "get_primary_assistant_workspace",
            "set_primary_assistant_workspace",
            "reset_assistant_workspace",
            "reorder_opened_workspaces",
            "scan_workspace_info",
            "get_file_editor_sync_hash",
            "reveal_in_explorer",
            "explorer_get_children_paginated",
            "list_directory_files",
            "compress_path",
            "decompress_path",
            "local_file_download",
            "upload_image_contexts",
            "resolve_browser_dropped_file_paths",
            "set_file_drop_preview_target",
            "compile_workspace_latex",
            "start_file_watch",
            "stop_file_watch",
            "get_watched_paths",
            "get_file_watch_status",
            "retry_file_watch",
            "search_get_repo_status",
            "search_build_index",
            "search_rebuild_index",
            "start_search_filenames_stream",
            "start_search_file_contents_stream",
            "get_external_source_control_snapshot",
            "load_acp_json_config",
            "save_acp_json_config",
            "probe_acp_client_requirements",
            "predownload_acp_client_adapter",
            "install_acp_client_cli",
            "stop_acp_client",
            "submit_acp_permission_response",
            "create_acp_flow_session",
            "start_acp_dialog_turn",
            "cancel_acp_dialog_turn",
            "get_acp_session_options",
            "get_acp_session_commands",
            "set_acp_session_model",
            "set_acp_session_config_option",
            "initialize_acp_clients",
            "get_acp_clients",
            "list_acp_clients",
            "get_acp_client_models",
            "export_config",
            "import_config",
            "validate_config",
            "get_global_config_health",
            "export_diagnostics_bundle",
            "append_flow_chat_diagnostics",
            "download_skill_market",
            "app_update_get_status",
            "app_update_check",
            "app_update_download",
            "app_update_apply_and_restart",
            "app_update_discard_staged",
            "get_prevent_sleep_enabled",
            "set_prevent_sleep_enabled",
            "hide_main_window_after_close_request",
            "show_main_window",
            "get_startup_native_trace",
            "get_clipboard_files",
            "get_clipboard_image",
            "write_clipboard_image",
            "debug_devtools_available",
            "debug_element_picked",
            "debug_open_devtools",
            "debug_close_devtools",
            "html_preview_create",
            "html_preview_read_resource",
            "html_preview_release",
            "list_character_packs",
            "import_character_pack",
            "delete_character_pack",
            "load_character_pack_asset",
            "frontend_update_candidate_ready",
            "frontend_update_candidate_failed",
            "get_frontend_update_status",
            "confirm_frontend_update",
            "rollback_frontend_update",
            "mark_openbitfun_control_surface_ready",
            "mark_openbitfun_control_surface_unready",
            "product_control_invoke",
            "report_openbitfun_control_result",
            "report_ide_control_result",
            "desktop_external_control",
        ];
        // 89 baseline infra_ext commands + 4 ACP catalog commands (initialize_acp_clients,
        // get_acp_clients, list_acp_clients, get_acp_client_models) = 93 unique commands.
        let unique_expected: HashSet<&str> = expected.iter().copied().collect();
        assert_eq!(unique_expected.len(), expected.len());
        assert_eq!(expected.len(), 93);
        assert_eq!(registered.len(), 93);
        for cmd in expected {
            assert!(
                registered.iter().any(|c| c == cmd),
                "Missing expected command '{cmd}'"
            );
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn workspace_icons_sync_hash_explorer_and_download_work_on_disk() {
        let (base, _store, router, events) = build_test_harness("fs-ext");
        let ws = base.join("project");
        fs::create_dir_all(ws.join("sub")).unwrap();
        fs::write(ws.join("alpha.rs"), "fn main() {}\r\n").unwrap();
        fs::write(ws.join("beta.txt"), "hello world\n").unwrap();

        // Workspace icon default + update + revision conflict check
        let icon_get = router
            .dispatch(
                "get_workspace_icon",
                serde_json::json!({ "request": { "workspaceId": "ws-1" } }),
                events.clone(),
            )
            .await;
        assert!(icon_get.error.is_none());
        assert_eq!(icon_get.result.as_ref().unwrap()["icon"]["version"], 1);
        assert_eq!(icon_get.result.as_ref().unwrap()["icon"]["revision"], 0);

        let icon_set = router
            .dispatch(
                "set_workspace_icon",
                serde_json::json!({
                    "request": {
                        "workspaceId": "ws-1",
                        "expectedRevision": 0,
                        "icon": { "kind": "default", "color": "blue", "glyph": "code" }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(icon_set.error.is_none());
        assert_eq!(icon_set.result.as_ref().unwrap()["icon"]["revision"], 1);
        assert_eq!(icon_set.result.as_ref().unwrap()["icon"]["color"], "blue");
        assert_eq!(icon_set.result.as_ref().unwrap()["icon"]["glyph"], "code");

        // Paginated children & list_directory_files
        let page = router
            .dispatch(
                "explorer_get_children_paginated",
                serde_json::json!({
                    "request": { "path": ws.to_string_lossy(), "offset": 0, "limit": 2 }
                }),
                events.clone(),
            )
            .await;
        assert!(page.error.is_none());
        let page_val = page.result.unwrap();
        assert_eq!(page_val["total"], 3);
        assert_eq!(page_val["hasMore"], true);
        assert_eq!(page_val["children"][0]["name"], "sub");

        let rs_files = router
            .dispatch(
                "list_directory_files",
                serde_json::json!({
                    "request": { "path": ws.to_string_lossy(), "extensions": ["rs"] }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(rs_files.result.unwrap(), serde_json::json!(["alpha.rs"]));

        // Editor sync hash matches normalized LF SHA-256
        let hash_res = router
            .dispatch(
                "get_file_editor_sync_hash",
                serde_json::json!({
                    "request": { "path": ws.join("alpha.rs").to_string_lossy() }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(
            hash_res.result.unwrap()["hash"],
            sha256_hex(b"fn main() {}\n")
        );

        // Chunked local_file_download
        let download_dest = ws.join("downloaded.bin");
        let begin = router
            .dispatch(
                "local_file_download",
                serde_json::json!({
                    "request": { "action": "begin", "destination": download_dest.to_string_lossy() }
                }),
                events.clone(),
            )
            .await;
        let dl_id = begin.result.unwrap()["id"].as_u64().unwrap();
        let write_res = router
            .dispatch(
                "local_file_download",
                serde_json::json!({
                    "request": { "action": "write", "id": dl_id, "offset": 0, "bytes": [102, 108, 105, 110, 116] }
                }),
                events.clone(),
            )
            .await;
        assert!(write_res.error.is_none());
        let finish_res = router
            .dispatch(
                "local_file_download",
                serde_json::json!({
                    "request": { "action": "finish", "id": dl_id, "size": 5 }
                }),
                events.clone(),
            )
            .await;
        assert!(finish_res.error.is_none());
        assert_eq!(fs::read(&download_dest).unwrap(), b"flint");

        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn watch_and_search_streams_match_contracts() {
        let (base, _store, router, events) = build_test_harness("watch-search");
        let ws = base.join("repo");
        fs::create_dir_all(&ws).unwrap();
        fs::write(ws.join("needle_file.rs"), "pub fn needle_fn() {}\n").unwrap();

        let mut rx = events.subscribe();

        // Watch lifecycle
        let start = router
            .dispatch(
                "start_file_watch",
                serde_json::json!({ "request": { "path": ws.to_string_lossy(), "recursive": true } }),
                events.clone(),
            )
            .await;
        assert!(start.error.is_none());
        let status = router
            .dispatch("get_file_watch_status", serde_json::json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert_eq!(status["healthy"], true);
        assert_eq!(status["watchedPaths"].as_array().unwrap().len(), 1);

        // Filename & content stream search
        let stream_start = router
            .dispatch(
                "start_search_file_contents_stream",
                serde_json::json!({
                    "request": { "rootPath": ws.to_string_lossy(), "pattern": "needle_fn", "searchId": "s-1" }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(stream_start.result.unwrap()["searchId"], "s-1");

        let mut saw_complete = false;
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Ok(evt)) =
                tokio::time::timeout(std::time::Duration::from_millis(200), rx.recv()).await
            {
                if evt.event == FILE_SEARCH_COMPLETE_EVENT && evt.payload["searchId"] == "s-1" {
                    assert_eq!(evt.payload["totalResults"], 1);
                    saw_complete = true;
                    break;
                }
            }
        }
        assert!(saw_complete, "expected file-search://complete event");

        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn external_source_unsupported_is_never_an_empty_scan() {
        let (base, _store, router, events) = build_test_harness("external-unsupported");
        for refresh in [false, true] {
            let reply = router
                .dispatch(
                    "get_external_source_control_snapshot",
                    serde_json::json!({ "request": { "forceRefresh": refresh } }),
                    events.clone(),
                )
                .await
                .result
                .unwrap();
            assert_eq!(reply["status"], "unsupported");
            assert_eq!(reply["code"], "host_capability_unavailable");
            assert_eq!(reply["retryable"], false);
            assert!(reply["supportedCommands"].as_array().unwrap().is_empty());
            assert_eq!(reply["hostCapabilities"]["canMutatePolicy"], false);
            assert!(reply["hostCapabilities"]
                .as_object()
                .unwrap()
                .values()
                .all(|v| v == false));
            assert!(reply.get("control").is_none() && reply.get("catalog").is_none());
        }
        let _ = fs::remove_dir_all(&base);
    }

    async fn attach_mock_acp_duplex(
        store: &Arc<InfraExtStore>,
        client_id: &str,
        events: &DaemonEventBus,
    ) -> Arc<tokio::sync::Mutex<Vec<Value>>> {
        let (client_stream, server_stream) = tokio::io::duplex(65_536);
        let (client_read, client_write) = tokio::io::split(client_stream);
        let (server_read, server_write) = tokio::io::split(server_stream);

        let recorded_methods = Arc::new(tokio::sync::Mutex::new(Vec::<Value>::new()));
        let recorded_bg = Arc::clone(&recorded_methods);
        let permission_waiters: Arc<DashMap<String, oneshot::Sender<Value>>> =
            Arc::new(DashMap::new());
        let cancel_notify = Arc::new(tokio::sync::Notify::new());
        let (srv_tx, mut srv_rx) = mpsc::unbounded_channel::<String>();

        tokio::spawn(async move {
            let mut w = server_write;
            while let Some(mut line) = srv_rx.recv().await {
                if !line.ends_with('\n') {
                    line.push('\n');
                }
                if w.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                let _ = w.flush().await;
            }
        });

        let perm_waiters_bg = Arc::clone(&permission_waiters);
        let cancel_bg = Arc::clone(&cancel_notify);
        let srv_tx_bg = srv_tx.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(server_read).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                recorded_bg.lock().await.push(msg.clone());
                let method = msg.get("method").and_then(Value::as_str).map(str::to_string);
                let id_val = msg.get("id").filter(|v| !v.is_null()).cloned();

                match (method.as_deref(), id_val) {
                    (None, Some(id)) => {
                        if let Some(key) = jsonrpc_id_key(&id) {
                            if let Some((_, tx)) = perm_waiters_bg.remove(&key) {
                                let _ = tx.send(msg.get("result").cloned().unwrap_or(Value::Null));
                            }
                        }
                    }
                    (Some("initialize"), Some(id)) => {
                        let resp = serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "protocolVersion": 1,
                                "agentCapabilities": {},
                            }
                        });
                        let _ = srv_tx_bg.send(serde_json::to_string(&resp).unwrap());
                    }
                    (Some("session/new"), Some(id)) => {
                        let resp = serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "sessionId": "agent-sess-42",
                                "models": {
                                    "currentModelId": "mock-sonnet",
                                    "availableModels": [
                                        { "modelId": "mock-sonnet", "name": "Mock Sonnet", "description": "anthropic/mock-sonnet" },
                                        { "modelId": "mock-opus", "name": "Mock Opus", "description": "anthropic/mock-opus" }
                                    ]
                                },
                                "configOptions": [
                                    {
                                        "id": "mode",
                                        "name": "Mode",
                                        "category": "mode",
                                        "type": "select",
                                        "currentValue": "default",
                                        "options": [
                                            { "value": "default", "name": "Default" },
                                            { "value": "plan", "name": "Plan" }
                                        ]
                                    }
                                ],
                                "availableCommands": [
                                    { "name": "review", "description": "Review code", "input": { "hint": "<target>" } }
                                ]
                            }
                        });
                        let _ = srv_tx_bg.send(serde_json::to_string(&resp).unwrap());
                    }
                    (Some("session/set_model"), Some(id)) => {
                        let resp = serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {}
                        });
                        let _ = srv_tx_bg.send(serde_json::to_string(&resp).unwrap());
                    }
                    (Some("session/set_config_option"), Some(id)) => {
                        let val = msg["params"]["value"].clone();
                        let resp = serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "configOptions": [
                                    {
                                        "id": "mode",
                                        "name": "Mode",
                                        "category": "mode",
                                        "type": "select",
                                        "currentValue": val,
                                        "options": [
                                            { "value": "default", "name": "Default" },
                                            { "value": "plan", "name": "Plan" }
                                        ]
                                    }
                                ]
                            }
                        });
                        let _ = srv_tx_bg.send(serde_json::to_string(&resp).unwrap());
                    }
                    (Some("session/prompt"), Some(id)) => {
                        let prompt_text = msg["params"]["prompt"][0]["text"]
                            .as_str()
                            .unwrap_or("")
                            .to_string();
                        let tx_prompt = srv_tx_bg.clone();
                        let perm_map = Arc::clone(&perm_waiters_bg);
                        let cancel_p = Arc::clone(&cancel_bg);
                        tokio::spawn(async move {
                            if prompt_text == "wait-for-cancel" {
                                cancel_p.notified().await;
                                let resp = serde_json::json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": { "stopReason": "cancelled" }
                                });
                                let _ = tx_prompt.send(serde_json::to_string(&resp).unwrap());
                                return;
                            }

                            if prompt_text == "run-with-permission" {
                                let send_notif = |update: Value| {
                                    let frame = serde_json::json!({
                                        "jsonrpc": "2.0",
                                        "method": "session/update",
                                        "params": {
                                            "sessionId": "agent-sess-42",
                                            "update": update,
                                        }
                                    });
                                    let _ = tx_prompt.send(serde_json::to_string(&frame).unwrap());
                                };

                                send_notif(serde_json::json!({
                                    "sessionUpdate": "agent_thought_chunk",
                                    "content": { "type": "text", "text": "Thinking..." }
                                }));
                                send_notif(serde_json::json!({
                                    "sessionUpdate": "tool_call",
                                    "toolCallId": "tc-1",
                                    "title": "Run shell",
                                    "kind": "execute",
                                    "status": "in_progress",
                                    "rawInput": { "cmd": "echo hi" }
                                }));

                                let (ptx, prx) = oneshot::channel();
                                perm_map.insert("perm-req-1".to_string(), ptx);
                                let perm_frame = serde_json::json!({
                                    "jsonrpc": "2.0",
                                    "id": "perm-req-1",
                                    "method": "session/request_permission",
                                    "params": {
                                        "sessionId": "agent-sess-42",
                                        "toolCall": { "toolCallId": "tc-1", "title": "Run shell" },
                                        "options": [
                                            { "optionId": "allow-1", "name": "Allow once", "kind": "allow_once" },
                                            { "optionId": "deny-1", "name": "Reject", "kind": "reject_once" }
                                        ]
                                    }
                                });
                                let _ = tx_prompt.send(serde_json::to_string(&perm_frame).unwrap());

                                let perm_res = tokio::time::timeout(Duration::from_secs(5), prx)
                                    .await
                                    .expect("permission response timeout")
                                    .expect("permission channel");
                                assert_eq!(perm_res["outcome"]["outcome"], "selected");
                                assert_eq!(perm_res["outcome"]["optionId"], "allow-1");

                                send_notif(serde_json::json!({
                                    "sessionUpdate": "tool_call_update",
                                    "toolCallId": "tc-1",
                                    "status": "completed",
                                    "rawOutput": { "stdout": "hi" }
                                }));
                                send_notif(serde_json::json!({
                                    "sessionUpdate": "agent_message_chunk",
                                    "content": { "type": "text", "text": "Done!" }
                                }));
                                send_notif(serde_json::json!({
                                    "sessionUpdate": "available_commands_update",
                                    "availableCommands": [{ "name": "ship", "description": "Ship it" }]
                                }));
                                send_notif(serde_json::json!({
                                    "sessionUpdate": "current_mode_update",
                                    "currentModeId": "plan"
                                }));
                                send_notif(serde_json::json!({
                                    "sessionUpdate": "plan",
                                    "entries": [{ "content": "Verify", "priority": "high", "status": "completed" }]
                                }));
                                send_notif(serde_json::json!({
                                    "sessionUpdate": "usage_update",
                                    "used": 1200,
                                    "size": 8000
                                }));
                            }

                            let resp = serde_json::json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": { "stopReason": "end_turn" }
                            });
                            let _ = tx_prompt.send(serde_json::to_string(&resp).unwrap());
                        });
                    }
                    (Some("session/cancel"), None) => {
                        cancel_bg.notify_waiters();
                    }
                    _ => {}
                }
            }
        });

        let client = AcpLiveClient::from_streams(
            client_id.to_string(),
            "ask".to_string(),
            client_read,
            client_write,
            None,
            None,
            Arc::new(std::sync::Mutex::new(Vec::new())),
            Arc::clone(&store.acp_live),
            events.clone(),
        );
        let init = client
            .send_request(
                "initialize",
                serde_json::json!({ "protocolVersion": 1, "clientCapabilities": {} }),
                Some(5),
            )
            .await
            .unwrap();
        assert_eq!(init["protocolVersion"], 1);
        store
            .acp_live
            .live_clients
            .insert(client_id.to_string(), client);
        recorded_methods
    }

    #[tokio::test]
    async fn html_preview_rejects_peer_create_and_read_before_local_lookup() {
        let (base, store, router, events) = build_test_harness("preview-device");
        let file = base.join("index.html");
        fs::write(&file, "local content").unwrap();
        let local = router
            .dispatch(
                "html_preview_create",
                serde_json::json!({ "request": { "filePath": file, "peerDeviceId": "local" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        for request in [
            serde_json::json!({ "filePath": file, "peerDeviceId": "other", "peerDeviceMode": false }),
            serde_json::json!({ "filePath": file, "peer_device_mode": true }),
            serde_json::json!({ "sessionId": local["sessionId"], "peer_device_id": "other" }),
        ] {
            for command in ["html_preview_create", "html_preview_read_resource"] {
                let reply = router
                    .dispatch(command, serde_json::json!({ "request": request }), events.clone())
                    .await;
                assert!(reply.result.is_none(), "{command} returned local data");
                assert!(reply.error.unwrap().message.contains("peer devices"));
            }
        }
        assert_eq!(store.html_previews.lock().await.len(), 1);
        router.dispatch("html_preview_release",serde_json::json!({"sessionId": local["sessionId"]}),events).await;
        fs::remove_dir_all(base).unwrap();
    }

    #[tokio::test]
    async fn html_preview_url_encodes_each_path_segment_once() {
        let (base, _store, router, events) = build_test_harness("preview-url");
        let relative = "docs #1/rev%23 café.html";
        fs::create_dir(base.join("docs #1")).unwrap();
        fs::write(base.join(relative), "encoded entry").unwrap();
        let preview = router
            .dispatch(
                "html_preview_create",
                serde_json::json!({ "request": { "workspacePath": base, "filePath": relative } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let url = url::Url::parse(preview["url"].as_str().unwrap()).unwrap();
        assert_eq!(url.host_str(), preview["sessionId"].as_str());
        assert_eq!(url.path(), "/rev%2523%20caf%C3%A9.html");
        assert!(url.fragment().is_none());
        assert!(url.query_pairs().any(|(k, v)| k == "previewToken" && !v.is_empty()));

        let decoded = urlencoding::decode(url.path().trim_start_matches('/')).unwrap();
        let reply = router
            .dispatch(
                "html_preview_read_resource",
                serde_json::json!({ "request": { "sessionId": preview["sessionId"], "resourcePath": decoded } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let resource = &reply["resource"];
        assert_eq!(resource["metadata"]["entryPath"], "rev%23 café.html");
        assert_eq!(resource["dataBase64"], base64_encode(b"encoded entry"));
        router.dispatch("html_preview_release",serde_json::json!({"sessionId": preview["sessionId"]}),events).await;
        fs::remove_dir_all(base).unwrap();
    }

    #[tokio::test]
    async fn html_preview_scripts_never_expand_the_page_root_or_enable_peer_reads() {
        let (base, _store, router, events) = build_test_harness("preview-scope");
        fs::create_dir(base.join("site")).unwrap();
        fs::write(base.join("site/index.html"), "page").unwrap();
        fs::write(base.join("site/site.css"), "style").unwrap();
        fs::write(base.join("unrelated.css"), "private").unwrap();
        #[cfg(unix)] std::os::unix::fs::symlink(base.join("unrelated.css"),base.join("site/link.css")).unwrap();
        for enabled in [false, true] {
            let args = serde_json::json!({"workspacePath":base,"filePath":"site/index.html","allowScripts":enabled});
            let preview = router.dispatch("html_preview_create", args.clone(), events.clone()).await.result.unwrap();
            for session in [None, Some(preview["sessionId"].clone())] {
                let mut request = args.clone();
                if let Some(sid) = session.as_ref() { request["sessionId"] = sid.clone(); }
                request["resourcePath"] = "site.css".into();
                let read = router.dispatch("html_preview_read_resource",request.clone(),events.clone()).await.result.unwrap();
                assert_eq!(read["resource"]["dataBase64"], base64_encode(b"style"));
                assert_eq!(read["resource"]["metadata"]["scriptsAllowed"], enabled && session.is_some());
                for rel in ["unrelated.css", "../unrelated.css", "link.css", ".git/config"] {
                    request["resourcePath"] = rel.into();
                    let reply = router.dispatch("html_preview_read_resource",request.clone(),events.clone()).await;
                    assert_ne!(reply.result.unwrap_or_default()["ok"], true);
                }
            }
            router.dispatch("html_preview_release",serde_json::json!({"sessionId":preview["sessionId"]}),events.clone()).await;
        }
        fs::remove_dir_all(base).unwrap();
    }

    #[tokio::test]
    async fn html_preview_head_uses_file_metadata_without_reading_the_body() {
        let (base, _store, router, events) = build_test_harness("preview-head");
        let file = base.join("entry.html");
        fs::write(&file, "body").unwrap();
        let read = |metadata_only, offset: u64| {
            router.dispatch(
                "html_preview_read_resource",
                serde_json::json!({ "request": { "filePath": file, "metadataOnly": metadata_only, "offset": offset } }),
                events.clone(),
            )
        };
        let get = read(false, 2).await.result.unwrap();
        let resource = &get["resource"];
        assert_eq!(resource["offset"], 2);
        assert_eq!(resource["dataBase64"], base64_encode(b"dy"));
        let eof = read(false, 4).await.result.unwrap();
        assert_eq!(eof["resource"]["metadata"], resource["metadata"]);
        assert_eq!(eof["resource"]["offset"], 4);
        assert_eq!(eof["resource"]["eof"], true);
        assert_eq!(eof["resource"]["dataBase64"], "");

        // Metadata remains available when another handle denies content reads.
        #[cfg(windows)]
        let exclusive = {
            use std::os::windows::fs::OpenOptionsExt;
            OpenOptions::new().read(true).share_mode(0).open(&file).unwrap()
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&file, fs::Permissions::from_mode(0o000)).unwrap();
        }
        let head = read(true, 2).await.result.unwrap();
        assert_eq!(head["resource"]["offset"], 2);
        let metadata = &head["resource"]["metadata"];
        assert_eq!(metadata, &resource["metadata"]);
        assert_eq!(metadata["size"], 4);
        assert_eq!(metadata["mimeType"], "text/html; charset=utf-8");
        assert!(head["resource"]["dataBase64"].is_null());
        #[cfg(windows)]
        drop(exclusive);
        fs::remove_dir_all(base).unwrap();
    }

    #[tokio::test]
    async fn acp_config_probe_sessions_and_html_preview_character_packs_work() {
        let (base, store, router, events) = build_test_harness("acp-preview");

        // ACP config load -> save -> reload
        let default_cfg = router
            .dispatch("load_acp_json_config", serde_json::json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert!(default_cfg.as_str().unwrap().contains("acpClients"));

        let custom_cfg = serde_json::json!({
            "acpClients": {
                "claude-code": { "name": "Claude Code", "command": "claude", "enabled": true }
            }
        })
        .to_string();
        let save_res = router
            .dispatch(
                "save_acp_json_config",
                serde_json::json!({ "jsonConfig": custom_cfg }),
                events.clone(),
            )
            .await;
        assert!(save_res.error.is_none());
        assert!(base.join("acp_config.json").is_file());

        let probes = router
            .dispatch(
                "probe_acp_client_requirements",
                serde_json::json!({ "request": {} }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert!(probes.as_array().unwrap().len() >= 5);

        let _recorded = attach_mock_acp_duplex(&store, "claude-code", &events).await;

        let session = router
            .dispatch(
                "create_acp_flow_session",
                serde_json::json!({
                    "request": { "clientId": "claude-code", "workspacePath": base.to_string_lossy() }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let sid = session["sessionId"].as_str().unwrap().to_string();
        let updated_opts = router
            .dispatch(
                "set_acp_session_model",
                serde_json::json!({
                    "request": { "sessionId": sid, "clientId": "claude-code", "modelId": "claude-opus-4-1" }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(updated_opts["currentModelId"], "claude-opus-4-1");

        // HTML preview create -> read -> release
        let html_file = base.join("index.html");
        fs::write(&html_file, "<html><body>Hi Flint</body></html>").unwrap();
        let preview = router
            .dispatch(
                "html_preview_create",
                serde_json::json!({ "request": { "filePath": html_file.to_string_lossy() } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let preview_sid = preview["sessionId"].as_str().unwrap().to_string();
        let read_res = router
            .dispatch(
                "html_preview_read_resource",
                serde_json::json!({ "request": { "sessionId": preview_sid } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(read_res["ok"], true);
        let decoded_html =
            base64_decode(read_res["resource"]["dataBase64"].as_str().unwrap()).unwrap();
        assert_eq!(decoded_html, b"<html><body>Hi Flint</body></html>");
        assert!(router
            .dispatch(
                "html_preview_release",
                serde_json::json!({ "request": { "sessionId": preview_sid } }),
                events.clone(),
            )
            .await
            .error
            .is_none());

        // Character pack import -> list -> load_asset -> delete
        let pack_src = base.join("src_pack");
        fs::create_dir_all(&pack_src).unwrap();
        fs::write(
            pack_src.join("manifest.json"),
            r#"{"id":"flint-fox","displayName":"Flint Fox","characterCount":2}"#,
        )
        .unwrap();
        fs::write(pack_src.join("scene.json"), b"{\"nodes\":[]}").unwrap();

        let imported = router
            .dispatch(
                "import_character_pack",
                serde_json::json!({ "request": { "path": pack_src.to_string_lossy() } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(imported["id"], "flint-fox");
        let pkg_path = imported["packagePath"].as_str().unwrap().to_string();

        let listed = router
            .dispatch("list_character_packs", serde_json::json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert_eq!(listed.as_array().unwrap().len(), 1);

        let asset_bytes = router
            .dispatch(
                "load_character_pack_asset",
                serde_json::json!({
                    "request": { "packagePath": pkg_path, "relativePath": "scene.json" }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let raw: Vec<u8> = serde_json::from_value(asset_bytes).unwrap();
        assert_eq!(raw, b"{\"nodes\":[]}");

        assert!(router
            .dispatch(
                "delete_character_pack",
                serde_json::json!({ "request": { "packagePath": pkg_path } }),
                events.clone(),
            )
            .await
            .error
            .is_none());
        assert_eq!(
            router
                .dispatch("list_character_packs", serde_json::json!({}), events.clone())
                .await
                .result
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            0
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn config_export_import_diagnostics_update_sleep_and_control_work() {
        let (base, store, router, events) = build_test_harness("cfg-ctrl");

        // Import -> Export -> Validate
        let import_res = router
            .dispatch(
                "import_config",
                serde_json::json!({
                    "request": {
                        "configData": {
                            "config": {
                                "logging": { "level": "info" },
                                "ai": { "apiKey": "sk-secret", "models": [] }
                            }
                        }
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(import_res["success"], true);

        let exported = router
            .dispatch("export_config", serde_json::json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert_eq!(exported["config"]["logging"]["level"], "info");
        assert_eq!(exported["redacted"], true);
        assert_eq!(exported["config"]["ai"]["apiKey"], "[REDACTED]");

        let exported_raw = router
            .dispatch(
                "export_config",
                serde_json::json!({ "request": { "includeSecrets": true } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(exported_raw["redacted"], false);
        assert_eq!(exported_raw["config"]["ai"]["apiKey"], "sk-secret");

        let valid = router
            .dispatch("validate_config", serde_json::json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert_eq!(valid["valid"], true);

        // Diagnostics bundle redacts secrets
        let bundle = router
            .dispatch("export_diagnostics_bundle", serde_json::json!({}), events.clone())
            .await
            .result
            .unwrap();
        let bundle_path = bundle["bundlePath"].as_str().unwrap();
        let bundle_text = fs::read_to_string(bundle_path).unwrap();
        assert!(!bundle_text.contains("sk-secret"));
        assert!(bundle_text.contains("[REDACTED]"));

        // App update status + real HTTP GitHub Releases check against a local mock server
        let mock_releases_payload = serde_json::json!([
            {
                "tag_name": "v1.0.12-preview.20261209-2",
                "name": "Flint v1.0.12-preview.20261209-2",
                "body": "Electron release notes",
                "html_url": "https://github.com/YunMengXue42/flint/releases/tag/v1.0.12-preview.20261209-2",
                "published_at": "2026-12-09T03:00:00Z",
                "draft": false,
                "prerelease": true,
                "assets": [
                    {
                        "name": "Flint-Electron-win-x64-1.0.12-setup.exe",
                        "browser_download_url": "https://github.com/YunMengXue42/flint/releases/download/v1.0.12-preview.20261209-2/Flint-Electron-win-x64-1.0.12-setup.exe",
                        "size": 150000000
                    },
                    {
                        "name": "Flint-Electron-mac-arm64-1.0.12.dmg",
                        "browser_download_url": "https://github.com/YunMengXue42/flint/releases/download/v1.0.12-preview.20261209-2/Flint-Electron-mac-arm64-1.0.12.dmg",
                        "size": 155000000
                    },
                    {
                        "name": "Flint-Electron-linux-x64-1.0.12.AppImage",
                        "browser_download_url": "https://github.com/YunMengXue42/flint/releases/download/v1.0.12-preview.20261209-2/Flint-Electron-linux-x64-1.0.12.AppImage",
                        "size": 140000000
                    },
                    {
                        "name": "SHA256SUMS.txt",
                        "browser_download_url": "https://github.com/YunMengXue42/flint/releases/download/v1.0.12-preview.20261209-2/SHA256SUMS.txt",
                        "size": 512
                    }
                ]
            }
        ]);
        let mock_app = axum::Router::new().route(
            "/repos/YunMengXue42/flint/releases",
            axum::routing::get({
                let payload = mock_releases_payload.clone();
                move || {
                    let payload = payload.clone();
                    async move { axum::Json(payload) }
                }
            }),
        );
        let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_addr = mock_listener.local_addr().unwrap();
        let mock_server = tokio::spawn(async move {
            let _ = axum::serve(mock_listener, mock_app).await;
        });
        {
            let mut upd_guard = store.app_update.lock().await;
            upd_guard.api_base = format!("http://{mock_addr}");
            upd_guard.installed_release_tag = Some("v1.0.12-preview.20261209-1".to_string());
        }

        let upd = router
            .dispatch("app_update_check", serde_json::json!({}), events.clone())
            .await
            .result
            .unwrap();
        mock_server.abort();
        assert_eq!(upd["currentVersion"], "1.0.12-test");
        assert_eq!(upd["repo"], "YunMengXue42/flint");
        assert_eq!(upd["updateAvailable"], true);
        assert_eq!(
            upd["latestRelease"]["tagName"],
            "v1.0.12-preview.20261209-2"
        );
        assert!(upd["latestRelease"]["checksumsUrl"].is_string());
        assert!(upd["lastCheckedAtUtc"].is_string());

        // Download must reject explicitly when install_mode is unpacked-direct
        {
            let mut upd_guard = store.app_update.lock().await;
            upd_guard.install_mode = Some("unpacked-direct".to_string());
            upd_guard.can_self_update = false;
        }
        let dl_resp = router
            .dispatch(
                "app_update_download",
                serde_json::json!({ "request": { "releaseTag": "v1.0.12-preview.20261209-2" } }),
                events.clone(),
            )
            .await;
        assert!(dl_resp.error.is_some());
        assert!(dl_resp
            .error
            .as_ref()
            .unwrap()
            .message
            .contains("unpacked-direct"));

        // Real streaming download + SHA-256 verification + safe apply + discard roundtrip
        let fake_asset_bytes = b"MZ\x90\x00flint-electron-installer-payload-test-1234567890".to_vec();
        let fake_asset_sha = sha256_hex(&fake_asset_bytes);
        let fake_asset_len = fake_asset_bytes.len() as u64;
        let checksums_good = format!(
            "\u{feff}{fake_asset_sha}  *Flint-Electron-win-x64-1.0.12-setup.exe\n\
             {fake_asset_sha}  Flint-Electron-mac-arm64-1.0.12.dmg\n\
             {fake_asset_sha}  Flint-Electron-linux-x64-1.0.12.AppImage\n"
        );
        let checksums_bad = format!(
            "{}  Flint-Electron-win-x64-1.0.12-setup.exe\n\
             {}  Flint-Electron-mac-arm64-1.0.12.dmg\n\
             {}  Flint-Electron-linux-x64-1.0.12.AppImage\n",
            "0".repeat(64),
            "0".repeat(64),
            "0".repeat(64)
        );
        let dl_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dl_addr = dl_listener.local_addr().unwrap();
        let dl_base = format!("http://{dl_addr}");
        let dl_releases_good = serde_json::json!([
            {
                "tag_name": "v1.0.12-preview.20261209-3",
                "name": "Flint v1.0.12-preview.20261209-3",
                "body": "Real download test",
                "html_url": "https://github.com/YunMengXue42/flint/releases/tag/v1.0.12-preview.20261209-3",
                "published_at": "2026-12-09T12:00:00Z",
                "draft": false,
                "prerelease": true,
                "assets": [
                    {
                        "name": "Flint-Electron-win-x64-1.0.12-setup.exe",
                        "browser_download_url": format!("{dl_base}/download/setup.exe"),
                        "size": fake_asset_len
                    },
                    {
                        "name": "Flint-Electron-mac-arm64-1.0.12.dmg",
                        "browser_download_url": format!("{dl_base}/download/app.dmg"),
                        "size": fake_asset_len
                    },
                    {
                        "name": "Flint-Electron-linux-x64-1.0.12.AppImage",
                        "browser_download_url": format!("{dl_base}/download/app.AppImage"),
                        "size": fake_asset_len
                    },
                    {
                        "name": "SHA256SUMS.txt",
                        "browser_download_url": format!("{dl_base}/download/SHA256SUMS.txt"),
                        "size": checksums_good.len() as u64
                    }
                ]
            }
        ]);
        let dl_app = axum::Router::new()
            .route(
                "/repos/YunMengXue42/flint/releases",
                axum::routing::get({
                    let payload = dl_releases_good.clone();
                    move || {
                        let payload = payload.clone();
                        async move { axum::Json(payload) }
                    }
                }),
            )
            .route(
                "/download/setup.exe",
                axum::routing::get({
                    let bytes = fake_asset_bytes.clone();
                    move || {
                        let bytes = bytes.clone();
                        async move { bytes }
                    }
                }),
            )
            .route(
                "/download/app.dmg",
                axum::routing::get({
                    let bytes = fake_asset_bytes.clone();
                    move || {
                        let bytes = bytes.clone();
                        async move { bytes }
                    }
                }),
            )
            .route(
                "/download/app.AppImage",
                axum::routing::get({
                    let bytes = fake_asset_bytes.clone();
                    move || {
                        let bytes = bytes.clone();
                        async move { bytes }
                    }
                }),
            )
            .route(
                "/download/SHA256SUMS.txt",
                axum::routing::get({
                    let text = checksums_good.clone();
                    move || {
                        let text = text.clone();
                        async move { text }
                    }
                }),
            )
            .route(
                "/download/SHA256SUMS-other.txt",
                axum::routing::get(|| async { format!("{}  {TAURI_ZIP}", "a".repeat(64)) }),
            )
            .route(
                "/download/SHA256SUMS-bad.txt",
                axum::routing::get({
                    let text = checksums_bad.clone();
                    move || {
                        let text = text.clone();
                        async move { text }
                    }
                }),
            );
        let dl_server = tokio::spawn(async move {
            let _ = axum::serve(dl_listener, dl_app).await;
        });

        let mut upd_rx = events.subscribe();
        {
            let mut upd_guard = store.app_update.lock().await;
            upd_guard.install_mode = Some("nsis".to_string());
            upd_guard.can_self_update = true;
            upd_guard.api_base = dl_base.clone();
            upd_guard.latest_release = None;
        }
        let receipt = router
            .dispatch(
                "app_update_download",
                serde_json::json!({ "request": { "releaseTag": "v1.0.12-preview.20261209-3" } }),
                events.clone(),
            )
            .await
            .result
            .expect("app_update_download should succeed with matching SHA-256");
        assert_eq!(receipt["download"]["phase"], "downloading");
        let downloaded = wait_for_update(&store, &receipt).await;
        assert_eq!(downloaded["download"]["phase"], "ready");
        assert_eq!(downloaded["staged"]["checksumVerified"], true);
        assert_eq!(downloaded["staged"]["binarySha256"], fake_asset_sha);
        assert_eq!(downloaded["staged"]["binaryBytes"], fake_asset_len);
        let staged_asset_path = downloaded["staged"]["assetPath"].as_str().unwrap().to_string();
        assert!(Path::new(&staged_asset_path).is_file());

        // Apply emits verified host://app-update-apply event
        assert!(router
            .dispatch("app_update_apply_and_restart", serde_json::json!({}), events.clone())
            .await
            .error
            .is_none());
        let mut saw_ready_progress = false;
        let mut saw_apply_event = false;
        while let Ok(ev) = upd_rx.try_recv() {
            if ev.event == APP_UPDATE_PROGRESS_EVENT && ev.payload["phase"] == "ready" {
                saw_ready_progress = true;
            }
            if ev.event == "host://app-update-apply" {
                assert_eq!(ev.payload["assetPath"], staged_asset_path);
                assert!(ev.payload["applyMode"].is_string());
                saw_apply_event = true;
            }
        }
        assert!(saw_ready_progress);
        assert!(saw_apply_event);

        // A restart loses in-memory publisher authority. Exercise both an
        // independently re-fetched digest and an unavailable release catalog.
        store.app_update.lock().await.verified_slot = None;
        router.dispatch("app_update_apply_and_restart", serde_json::json!({}), events.clone()).await.result.unwrap();
        assert_eq!(upd_rx.try_recv().unwrap().payload["assetPath"],staged_asset_path);
        store.app_update.lock().await.api_base = format!("{dl_base}/offline");
        router.dispatch("app_update_apply_and_restart", serde_json::json!({}), events.clone()).await.result.unwrap();
        let manual = upd_rx.try_recv().unwrap();
        assert!(manual.payload["assetPath"].is_null() && manual.payload["staged"].is_null());
        assert!(manual.payload["releaseUrl"].is_string());
        store.app_update.lock().await.api_base = dl_base.clone();

        // Discard deletes staged artifact on disk and resets state
        let discarded = router
            .dispatch("app_update_discard_staged", serde_json::json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert!(discarded["staged"].is_null());
        assert!(!Path::new(&staged_asset_path).exists());

        // An advertised manifest must verify this specific package, even when a
        // dual-track release has a valid digest for its other artifact.
        for (path, expected) in [
            ("SHA256SUMS-bad.txt", "SHA-256 verification failed"),
            ("missing-manifest.txt", "HTTP 404"),
            ("SHA256SUMS-other.txt", "no valid entry"),
        ] {
            store.app_update.lock().await.latest_release.as_mut().unwrap()["checksumsUrl"] =
                Value::String(format!("{dl_base}/download/{path}"));
            let response = router.dispatch(
                "app_update_download",
                serde_json::json!({ "request": { "releaseTag": "v1.0.12-preview.20261209-3" } }),
                events.clone(),
            ).await;
            let final_status = wait_for_update(&store, &response.result.unwrap()).await;
            assert!(final_status["download"]["error"].as_str().unwrap().contains(expected));
            assert!(store.app_update.lock().await.staged.is_none());
            assert!(!Path::new(&staged_asset_path).exists());
        }
        // A legacy manifest and an absent publisher manifest can only lead to
        // the release page, even if the local file's own hash is correct.
        store.app_update.lock().await.latest_release.as_mut().unwrap()["checksumsUrl"] = Value::Null;
        let receipt = router.dispatch("app_update_download", serde_json::json!({}), events.clone()).await.result.unwrap();
        assert!(wait_for_update(&store,&receipt).await["download"]["error"].as_str().unwrap().contains("No publisher checksum"));
        let mut unchecked = downloaded["staged"].clone();
        unchecked["checksumVerified"] = false.into();
        store.app_update.lock().await.staged = Some(unchecked);
        let mut rx = events.subscribe();
        let apply = router.dispatch("app_update_apply_and_restart",serde_json::json!({}),events.clone()).await;
        assert!(apply.error.is_none());
        let manual = rx.try_recv().unwrap();
        assert!(manual.payload["assetPath"].is_null() && manual.payload["staged"].is_null());
        assert!(manual.payload["releaseUrl"].as_str().unwrap().ends_with("/releases"));
        // Hold the publisher request open. A second start returns the same
        // task; only cancelling that task can terminate it.
        let stalled = tokio::net::TcpListener::bind(("127.0.0.1",0)).await.unwrap();
        store.app_update.lock().await.latest_release.as_mut().unwrap()["checksumsUrl"] =
            format!("http://{}/manifest",stalled.local_addr().unwrap()).into();
        let download = || router.dispatch("app_update_download", serde_json::json!({}), events.clone());
        let receipt = download().await.result.unwrap();
        let (_socket,_) = tokio::time::timeout(Duration::from_secs(2),stalled.accept()).await.unwrap().unwrap();
        assert_eq!(receipt["download"]["taskId"], download().await.result.unwrap()["download"]["taskId"]);
        let cancel = |id: Value| router.dispatch("app_update_download",serde_json::json!({"request":{"action":"cancel","taskId":id}}),events.clone());
        assert!(cancel("other-task".into()).await.error.is_some());
        cancel(receipt["download"]["taskId"].clone()).await.result.unwrap();
        assert_eq!(wait_for_update(&store,&receipt).await["download"]["phase"],"cancelled");
        assert!(!Path::new(&staged_asset_path).exists());
        dl_server.abort();

        // Artifact classification & checksum parser checks
        assert_eq!(
            classify_update_artifact("Flint-1.0.12-x64-setup.exe"),
            ("nsis-installer", "launch-installer")
        );
        assert_eq!(
            classify_update_artifact("Flint-1.0.12-x64-portable.exe"),
            ("portable-exe", "reveal-package")
        );
        assert_eq!(
            classify_update_artifact("Flint-1.0.12-arm64.dmg"),
            ("dmg", "open-package")
        );
        assert_eq!(
            classify_update_artifact("Flint-1.0.12-x64.AppImage"),
            ("appimage", "reveal-package")
        );
        assert_eq!(
            parse_sha256_for_asset(&checksums_good, "flint-electron-win-x64-1.0.12-setup.exe")
                .as_deref(),
            Some(fake_asset_sha.as_str())
        );

        // Search index commands must report explicit unavailability instead of fake completed tasks
        let search_err = router
            .dispatch(
                "search_get_repo_status",
                serde_json::json!({ "request": { "rootPath": base.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        assert!(search_err.error.is_some());
        assert!(search_err
            .error
            .as_ref()
            .unwrap()
            .message
            .contains("disabled"));

        // Unit checks for install dir resolution, metadata detection, and release comparison
        assert_eq!(
            resolve_electron_install_dir(Path::new("/opt/flint/electron-app/resources/bin")),
            PathBuf::from("/opt/flint/electron-app")
        );
        assert!(is_remote_release_newer(
            Some("v1.0.12-preview.20261209-1"),
            "v1.0.12-preview.20261209-2"
        ));
        assert!(is_remote_release_newer(
            Some("v1.0.12-preview.20261209-1"),
            "v1.0.12"
        ));
        assert!(!is_remote_release_newer(
            Some("v1.0.12-preview.20261209-1"),
            "v1.0.12-preview.20261209-1"
        ));
        let unpacked_root = base.join("unpacked-layout");
        let electron_root = unpacked_root.join("electron-app");
        fs::create_dir_all(electron_root.join("resources").join("web-ui").join("dist")).unwrap();
        fs::write(
            unpacked_root.join("active-runtime.json"),
            r#"{"releaseTag":"v1.0.12-preview.20261209-1","installMode":"unpacked-direct"}"#,
        )
        .unwrap();
        fs::write(
            electron_root
                .join("resources")
                .join("web-ui")
                .join("dist")
                .join("version.json"),
            r#"{"gitCommit":"70b7a36"}"#,
        )
        .unwrap();
        let detected = detect_installed_release_metadata(&electron_root, "1.0.12");
        assert_eq!(
            detected.release_tag.as_deref(),
            Some("v1.0.12-preview.20261209-1")
        );
        assert_eq!(detected.install_mode.as_deref(), Some("unpacked-direct"));
        assert_eq!(detected.git_head.as_deref(), Some("70b7a36"));

        // Prevent sleep roundtrip
        assert!(router
            .dispatch(
                "set_prevent_sleep_enabled",
                serde_json::json!({ "request": { "enabled": true } }),
                events.clone(),
            )
            .await
            .error
            .is_none());
        assert_eq!(
            router
                .dispatch("get_prevent_sleep_enabled", serde_json::json!({}), events.clone())
                .await
                .result
                .unwrap(),
            Value::Bool(true)
        );

        // Desktop external control issue & revoke
        let issued = router
            .dispatch(
                "desktop_external_control",
                serde_json::json!({
                    "request": { "operation": "issue", "name": "CI Bot", "workspaceIds": ["ws-1"] }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert!(issued["token"].as_str().unwrap().starts_with("flint_ext_"));
        let grant_id = issued["grants"][0]["id"].as_str().unwrap().to_string();
        let revoked = router
            .dispatch(
                "desktop_external_control",
                serde_json::json!({ "request": { "operation": "revoke", "id": grant_id } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert!(revoked["grants"].as_array().unwrap().is_empty());

        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn acp_turn_lifecycle_search_cancel_uploaded_images_bounding_clipboard_and_chunked_io() {
        let (base, store, router, events) = build_test_harness("bounds-io");

        // 1. ACP turn lifecycle: create_acp_flow_session -> start_acp_dialog_turn -> cancel_acp_dialog_turn
        let _recorded = attach_mock_acp_duplex(&store, "codex", &events).await;
        let sess = router
            .dispatch(
                "create_acp_flow_session",
                serde_json::json!({ "request": { "clientId": "codex" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let sid = sess["sessionId"].as_str().unwrap().to_string();

        let started = router
            .dispatch(
                "start_acp_dialog_turn",
                serde_json::json!({
                    "request": {
                        "sessionId": sid,
                        "clientId": "codex",
                        "turnId": "acp-turn-1",
                        "userInput": "hello"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(started.error.is_none());

        let cancelled = router
            .dispatch(
                "cancel_acp_dialog_turn",
                serde_json::json!({
                    "request": {
                        "sessionId": sid,
                        "clientId": "codex",
                        "turnId": "acp-turn-1"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(cancelled.error.is_none());
        {
            let rt = store.acp_runtime.lock().await;
            let state = rt.sessions.get(&sid).unwrap();
            assert!(state.cancelled_turns.contains("acp-turn-1"));
        }

        // 2. upload_image_contexts strips raw data_url from RAM and bounds count <= MAX_UPLOADED_IMAGES
        let sample_b64 = base64_encode(b"fake-png-bytes");
        let data_url = format!("data:image/png;base64,{sample_b64}");
        let total_imgs = MAX_UPLOADED_IMAGES + 10;
        let mut img_batch = Vec::with_capacity(total_imgs);
        for i in 0..total_imgs {
            img_batch.push(serde_json::json!({
                "id": format!("img-{i}"),
                "imageName": format!("img-{i}.png"),
                "dataUrl": data_url,
            }));
        }
        let uploaded = router
            .dispatch(
                "upload_image_contexts",
                serde_json::json!({ "request": { "images": img_batch } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(uploaded.as_array().unwrap().len(), total_imgs);
        {
            let guard = store.uploaded_images.lock().await;
            assert_eq!(guard.len(), MAX_UPLOADED_IMAGES);
            for rec in guard.values() {
                assert!(rec.get("dataUrl").is_none());
                assert!(rec.get("data_url").is_none());
                assert!(rec.get("image_path").and_then(Value::as_str).is_some());
            }
        }

        // 3. Search stream cancellation token stops traversal and emits cancelled completion
        let ws = base.join("search_ws");
        fs::create_dir_all(&ws).unwrap();
        for i in 0..10 {
            fs::write(ws.join(format!("file_{i}.txt")), "needle inside\n").unwrap();
        }
        let pre_cancelled = AtomicBool::new(true);
        let (groups, truncated, docs) = run_content_search_stream_sync(
            &ws,
            "needle",
            false,
            false,
            false,
            100,
            Some(&pre_cancelled),
        )
        .unwrap();
        assert!(groups.is_empty());
        assert!(!truncated);
        assert_eq!(docs, 0);

        let mut rx = events.subscribe();
        let started_search = router
            .dispatch(
                "start_search_file_contents_stream",
                serde_json::json!({
                    "request": {
                        "searchId": "cancel-me-1",
                        "rootPath": ws.to_string_lossy(),
                        "pattern": "needle"
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(started_search["searchId"], "cancel-me-1");
        let _ = store.cancel_search_stream("cancel-me-1").await;
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        let mut saw_complete = false;
        while tokio::time::Instant::now() < deadline {
            if let Ok(Ok(evt)) =
                tokio::time::timeout(std::time::Duration::from_millis(200), rx.recv()).await
            {
                if evt.event == FILE_SEARCH_COMPLETE_EVENT
                    && evt.payload["searchId"] == "cancel-me-1"
                {
                    saw_complete = true;
                    break;
                }
            }
        }
        assert!(saw_complete);
        assert!(store
            .active_searches
            .lock()
            .await
            .get("cancel-me-1")
            .is_none());

        // 4. Chunked workspace_file_upload & local_file_download via spawn_blocking
        let up_begin = router
            .dispatch(
                "workspace_file_upload",
                serde_json::json!({
                    "request": {
                        "action": "begin",
                        "workspacePath": ws.to_string_lossy(),
                        "relativePath": "nested/uploaded.txt"
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let upload_id = up_begin["uploadId"].as_str().unwrap().to_string();
        assert!(router
            .dispatch(
                "workspace_file_upload",
                serde_json::json!({
                    "request": {
                        "action": "write",
                        "uploadId": upload_id,
                        "bytes": b"hello ".to_vec()
                    }
                }),
                events.clone(),
            )
            .await
            .error
            .is_none());
        let up_done = router
            .dispatch(
                "workspace_file_upload",
                serde_json::json!({
                    "request": { "action": "finish", "uploadId": upload_id }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(up_done["status"], "completed");
        assert_eq!(
            fs::read_to_string(ws.join("nested").join("uploaded.txt")).unwrap(),
            "hello "
        );

        let dl_dest = base.join("dl").join("out.bin");
        let dl_begin = router
            .dispatch(
                "local_file_download",
                serde_json::json!({
                    "request": { "action": "begin", "destination": dl_dest.to_string_lossy() }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let dl_id = dl_begin["id"].as_u64().unwrap();
        assert!(router
            .dispatch(
                "local_file_download",
                serde_json::json!({
                    "request": { "action": "write", "id": dl_id, "offset": 0, "bytes": b"abc".to_vec() }
                }),
                events.clone(),
            )
            .await
            .error
            .is_none());
        assert!(router
            .dispatch(
                "local_file_download",
                serde_json::json!({
                    "request": { "action": "finish", "id": dl_id, "size": 3 }
                }),
                events.clone(),
            )
            .await
            .error
            .is_none());
        assert_eq!(fs::read(&dl_dest).unwrap(), b"abc");

        // 5. Clipboard image & files commands + app_update_get_status / discard_staged
        assert!(router
            .dispatch(
                "write_clipboard_image",
                serde_json::json!({ "request": { "base64": sample_b64, "mimeType": "image/png" } }),
                events.clone(),
            )
            .await
            .error
            .is_none());
        let clip_img = router
            .dispatch("get_clipboard_image", serde_json::json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert_eq!(clip_img["base64"], sample_b64);
        let clip_files = router
            .dispatch("get_clipboard_files", serde_json::json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert!(clip_files["files"].is_array());

        let upd_status = router
            .dispatch("app_update_get_status", serde_json::json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert_eq!(upd_status["currentVersion"], "1.0.12-test");
        let upd_discard = router
            .dispatch("app_update_discard_staged", serde_json::json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert!(upd_discard["staged"].is_null());

        // 6. Map pruning bounds under load (control_host & frontend_updates & html_previews)
        for i in 0..(MAX_CONTROL_RESULTS + 20) {
            let _ = router
                .dispatch(
                    "report_openbitfun_control_result",
                    serde_json::json!({ "request": { "requestId": format!("ctrl-{i}"), "ok": true } }),
                    events.clone(),
                )
                .await;
        }
        assert_eq!(
            store.control_host.lock().await.last_control_results.len(),
            0, "unsolicited replies must not enter the result cache"
        );
        for i in 0..(MAX_FRONTEND_UPDATES + 10) {
            let _ = router
                .dispatch(
                    "frontend_update_candidate_ready",
                    serde_json::json!({ "request": { "transactionId": format!("tx-{i}") } }),
                    events.clone(),
                )
                .await;
        }
        assert_eq!(
            store.frontend_updates.lock().await.len(),
            MAX_FRONTEND_UPDATES
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn file_watch_notify_detects_create_modify_ignores_git_and_stops_cleanly() {
        let (base, store, router, events) = build_test_harness("notify-watch");
        let ws = base.join("watched_ws");
        fs::create_dir_all(ws.join(".git")).unwrap();

        let mut rx = events.subscribe();

        let start = router
            .dispatch(
                "start_file_watch",
                serde_json::json!({
                    "request": { "path": ws.to_string_lossy(), "recursive": true }
                }),
                events.clone(),
            )
            .await;
        assert!(start.error.is_none(), "start_file_watch error: {:?}", start.error);

        // Give OS watcher backend a brief moment to arm.
        tokio::time::sleep(Duration::from_millis(120)).await;

        // 1. Write a noisy file inside `.git` and a real workspace file.
        fs::write(ws.join(".git").join("HEAD"), "ref: refs/heads/main\n").unwrap();
        let real_file = ws.join("watched_note.txt");
        fs::write(&real_file, "initial content\n").unwrap();

        let mut saw_real_file = false;
        let mut saw_git_file = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Ok(evt)) = tokio::time::timeout(Duration::from_millis(250), rx.recv()).await {
                if evt.event == FILE_SYSTEM_CHANGED_EVENT {
                    if let Some(arr) = evt.payload.as_array() {
                        for item in arr {
                            let path_str = item["path"].as_str().unwrap_or("");
                            if path_str.contains(".git") {
                                saw_git_file = true;
                            }
                            if path_str.ends_with("watched_note.txt") {
                                saw_real_file = true;
                            }
                        }
                    }
                    if saw_real_file {
                        break;
                    }
                }
            }
        }
        assert!(saw_real_file, "expected notify file-system-changed event for watched_note.txt");
        assert!(!saw_git_file, ".git changes must be filtered out");

        // 2. Modify the watched file and observe another event.
        fs::write(&real_file, "modified content\n").unwrap();
        let mut saw_modify = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Ok(evt)) = tokio::time::timeout(Duration::from_millis(250), rx.recv()).await {
                if evt.event == FILE_SYSTEM_CHANGED_EVENT {
                    if let Some(arr) = evt.payload.as_array() {
                        if arr.iter().any(|item| {
                            item["path"]
                                .as_str()
                                .is_some_and(|p| p.ends_with("watched_note.txt"))
                        }) {
                            saw_modify = true;
                            break;
                        }
                    }
                }
            }
        }
        assert!(saw_modify, "expected modify event for watched_note.txt");

        // 3. Stop watch and confirm no further events arrive.
        let stop = router
            .dispatch(
                "stop_file_watch",
                serde_json::json!({ "request": { "path": ws.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        assert!(stop.error.is_none());

        let watched = router
            .dispatch("get_watched_paths", serde_json::json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert!(watched.as_array().unwrap().is_empty());

        // Drain any trailing queued events before testing post-stop silence.
        while tokio::time::timeout(Duration::from_millis(50), rx.recv())
            .await
            .is_ok()
        {}

        fs::write(ws.join("after_stop.txt"), "should not emit\n").unwrap();
        let mut saw_after_stop = false;
        let quiet_deadline = tokio::time::Instant::now() + Duration::from_millis(400);
        while tokio::time::Instant::now() < quiet_deadline {
            if let Ok(Ok(evt)) = tokio::time::timeout(Duration::from_millis(100), rx.recv()).await {
                if evt.event == FILE_SYSTEM_CHANGED_EVENT {
                    if let Some(arr) = evt.payload.as_array() {
                        if arr.iter().any(|item| {
                            item["path"]
                                .as_str()
                                .is_some_and(|p| p.ends_with("after_stop.txt"))
                        }) {
                            saw_after_stop = true;
                        }
                    }
                }
            }
        }
        assert!(!saw_after_stop, "stopped file watcher must not emit events");

        // 4. Re-watch and verify shutdown_all cleans up watcher state.
        let restart = router
            .dispatch(
                "start_file_watch",
                serde_json::json!({ "request": { "path": ws.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        assert!(restart.error.is_none());
        store.shutdown_all().await;
        assert!(store.file_watch.lock().await.watches.is_empty());
        assert!(store.file_watch.lock().await.watcher.is_none());

        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn acp_duplex_roundtrip_initialize_new_prompt_permission_and_cancel() {
        let base = fresh_test_dir("acp-duplex");
        let config_store = Arc::new(ConfigStore::new(base.join("config").join("app.json")));
        let workspace_store = Arc::new(WorkspaceStore::new(base.join("workspaces.json")));
        let store = Arc::new(InfraExtStore::new(
            base.clone(),
            config_store,
            workspace_store,
            "1.0.12-test",
        ));
        let mut router = DaemonRouter::new();
        register_infra_ext_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(256);
        let mut rx = events.subscribe();

        let recorded = attach_mock_acp_duplex(&store, "claude-code", &events).await;

        // 1. create_acp_flow_session -> session/new + models + commands
        let sess = router
            .dispatch(
                "create_acp_flow_session",
                serde_json::json!({
                    "request": {
                        "clientId": "claude-code",
                        "sessionName": "Duplex Session",
                        "workspacePath": base.to_string_lossy(),
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let sid = sess["sessionId"].as_str().unwrap().to_string();
        assert_eq!(sess["sessionName"], "Duplex Session");
        assert_eq!(sess["agentType"], "acp:claude-code");

        let opts = router
            .dispatch(
                "get_acp_session_options",
                serde_json::json!({ "request": { "sessionId": sid, "clientId": "claude-code" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(opts["currentModelId"], "mock-sonnet");
        assert_eq!(opts["availableModels"].as_array().unwrap().len(), 2);
        assert_eq!(opts["availableCommands"][0]["name"], "review");
        assert_eq!(opts["availableCommands"][0]["inputHint"], "<target>");

        // 2. set_acp_session_model & set_acp_session_config_option send real RPCs
        let model_opts = router
            .dispatch(
                "set_acp_session_model",
                serde_json::json!({
                    "request": { "sessionId": sid, "clientId": "claude-code", "modelId": "mock-opus" }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(model_opts["currentModelId"], "mock-opus");

        let cfg_opts = router
            .dispatch(
                "set_acp_session_config_option",
                serde_json::json!({
                    "request": {
                        "sessionId": sid,
                        "clientId": "claude-code",
                        "configId": "mode",
                        "value": { "type": "select", "value": "plan" }
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(cfg_opts["configOptions"][0]["currentValue"], "plan");

        // 3. start_acp_dialog_turn with streaming updates + interactive permission approval
        let turn_res = router
            .dispatch(
                "start_acp_dialog_turn",
                serde_json::json!({
                    "request": {
                        "sessionId": sid,
                        "clientId": "claude-code",
                        "turnId": "turn-perm-1",
                        "userInput": "run-with-permission"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(turn_res.error.is_none());

        let mut saw_thought = false;
        let mut saw_tool_start = false;
        let mut saw_tool_done = false;
        let mut saw_text = false;
        let mut saw_plan = false;
        let mut saw_usage = false;
        let mut saw_turn_completed = false;
        let mut resolved_permission = false;

        let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Ok(evt)) = tokio::time::timeout(Duration::from_millis(250), rx.recv()).await {
                match evt.event.as_str() {
                    "backend-event-acppermissionrequest" if !resolved_permission => {
                        let pid = evt.payload["permissionId"].as_str().unwrap().to_string();
                        assert_eq!(evt.payload["sessionId"], sid);
                        let perm_reply = router
                            .dispatch(
                                "submit_acp_permission_response",
                                serde_json::json!({
                                    "request": {
                                        "permissionId": pid,
                                        "approve": true,
                                        "optionId": "allow-1"
                                    }
                                }),
                                events.clone(),
                            )
                            .await;
                        assert!(perm_reply.error.is_none());
                        assert_eq!(perm_reply.result.unwrap()["resolved"], true);
                        resolved_permission = true;
                    }
                    "agentic://text-chunk" => {
                        if evt.payload.get("contentType").and_then(Value::as_str) == Some("thinking")
                        {
                            if evt.payload["text"] == "Thinking..." {
                                saw_thought = true;
                            }
                        } else if evt.payload["text"] == "Done!" {
                            saw_text = true;
                        }
                    }
                    "agentic://tool-event" => {
                        match evt.payload["toolEvent"]["event_type"].as_str() {
                            Some("Started") => saw_tool_start = true,
                            Some("Completed") => saw_tool_done = true,
                            _ => {}
                        }
                    }
                    "agentic://acp-plan-updated" => {
                        saw_plan = evt.payload["entries"][0]["content"] == "Verify";
                    }
                    "agentic://acp-context-usage-updated" => {
                        saw_usage = evt.payload["used"] == 1200 && evt.payload["size"] == 8000;
                    }
                    "agentic://dialog-turn-completed"
                        if evt.payload["turnId"] == "turn-perm-1" =>
                    {
                        assert_eq!(evt.payload["finalText"], "Done!");
                        saw_turn_completed = true;
                        break;
                    }
                    _ => {}
                }
            }
        }

        assert!(resolved_permission, "expected backend-event-acppermissionrequest");
        assert!(saw_thought, "expected agent_thought_chunk");
        assert!(saw_tool_start, "expected tool_call Started");
        assert!(saw_tool_done, "expected tool_call_update Completed");
        assert!(saw_text, "expected agent_message_chunk");
        assert!(saw_plan, "expected plan update");
        assert!(saw_usage, "expected usage update");
        assert!(saw_turn_completed, "expected dialog-turn-completed");

        // 4. Turn cancellation sends session/cancel and settles with dialog-turn-cancelled
        let cancel_turn_start = router
            .dispatch(
                "start_acp_dialog_turn",
                serde_json::json!({
                    "request": {
                        "sessionId": sid,
                        "clientId": "claude-code",
                        "turnId": "turn-cancel-2",
                        "userInput": "wait-for-cancel"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(cancel_turn_start.error.is_none());

        tokio::time::sleep(Duration::from_millis(50)).await;
        let cancel_res = router
            .dispatch(
                "cancel_acp_dialog_turn",
                serde_json::json!({
                    "request": {
                        "sessionId": sid,
                        "clientId": "claude-code",
                        "turnId": "turn-cancel-2"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(cancel_res.error.is_none());

        let mut saw_dialog_cancelled = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Ok(evt)) = tokio::time::timeout(Duration::from_millis(200), rx.recv()).await {
                if evt.event == "agentic://dialog-turn-cancelled"
                    && evt.payload["turnId"] == "turn-cancel-2"
                {
                    saw_dialog_cancelled = true;
                    break;
                }
            }
        }
        assert!(saw_dialog_cancelled, "expected dialog-turn-cancelled");

        let frames = recorded.lock().await;
        assert!(frames.iter().any(|f| f["method"] == "initialize"));
        assert!(frames.iter().any(|f| f["method"] == "session/new"));
        assert!(frames.iter().any(|f| f["method"] == "session/set_model"));
        assert!(frames.iter().any(|f| f["method"] == "session/set_config_option"));
        assert!(frames.iter().any(|f| f["method"] == "session/prompt"));
        assert!(frames.iter().any(|f| f["method"] == "session/cancel"));
        drop(frames);

        // 5. stop_acp_client & shutdown_all clean up cleanly
        let stop_res = router
            .dispatch(
                "stop_acp_client",
                serde_json::json!({ "request": { "clientId": "claude-code" } }),
                events.clone(),
            )
            .await;
        assert!(stop_res.error.is_none());
        assert!(store.acp_live.live_clients.is_empty());

        store.shutdown_all().await;
        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn acp_missing_binary_reports_graceful_error_and_probes_via_which() {
        let (base, store, router, events) = build_test_harness("acp-missing");
        let missing_cfg = serde_json::json!({
            "acpClients": {
                "missing-agent": {
                    "name": "Missing Agent",
                    "command": "definitely-not-installed-flint-acp-bin-xyz",
                    "enabled": true
                }
            }
        })
        .to_string();
        assert!(router
            .dispatch(
                "save_acp_json_config",
                serde_json::json!({ "jsonConfig": missing_cfg }),
                events.clone(),
            )
            .await
            .error
            .is_none());

        let probes = router
            .dispatch(
                "probe_acp_client_requirements",
                serde_json::json!({}),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let probe_arr = probes.as_array().unwrap();
        let missing_probe = probe_arr
            .iter()
            .find(|p| p["id"] == "missing-agent")
            .expect("custom client in probes");
        assert_eq!(missing_probe["runnable"], false);
        assert_eq!(missing_probe["tool"]["installed"], false);
        // Builtin presets like flint-freehand, dsh, omp, cursor, opencode, agy are included.
        assert!(probe_arr.iter().any(|p| p["id"] == "flint-freehand"));
        assert!(probe_arr.iter().any(|p| p["id"] == "opencode"));
        assert!(probe_arr.iter().any(|p| p["id"] == "agy"));
        assert!(probe_arr.iter().any(|p| p["id"] == "dsh"));
        assert!(probe_arr.iter().any(|p| p["id"] == "omp"));
        assert!(probe_arr.iter().any(|p| p["id"] == "cursor"));

        let mut rx = events.subscribe();
        let create_res = router
            .dispatch(
                "create_acp_flow_session",
                serde_json::json!({
                    "request": { "clientId": "missing-agent", "workspacePath": base.to_string_lossy() }
                }),
                events.clone(),
            )
            .await;
        assert!(create_res.error.is_some());
        let err_msg = &create_res.error.unwrap().message;
        assert!(err_msg.contains("not found on PATH"));

        let mut saw_failed_status = false;
        while let Ok(Ok(evt)) = tokio::time::timeout(Duration::from_millis(100), rx.recv()).await {
            if evt.event == "acp://client-status-changed"
                && evt.payload["clientId"] == "missing-agent"
                && evt.payload["status"] == "failed"
            {
                saw_failed_status = true;
                break;
            }
        }
        assert!(saw_failed_status);

        store.shutdown_all().await;
        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn acp_config_syncs_with_app_json_and_lists_clients_and_cached_models() {
        let base = fresh_test_dir("acp-app-json-sync");
        let app_json_path = base.join("config").join("app.json");
        fs::create_dir_all(app_json_path.parent().unwrap()).unwrap();

        // 1. Pre-seed Tauri-format config/app.json with "acp_clients" -> { "acpClients": { ... } }
        let seeded_app_json = serde_json::json!({
            "theme": "dark",
            "acp_clients": {
                "acpClients": {
                    "codex": {
                        "name": "Codex Custom",
                        "command": "codex-custom-bin",
                        "args": ["acp", "--fast"],
                        "enabled": true,
                        "readonly": true,
                        "permissionMode": "allow_once",
                        "subagent": {
                            "enabled": true,
                            "description": "Custom coding harness",
                            "bestFor": "Deep refactors"
                        }
                    },
                    "my-local-agent": {
                        "name": "My Local Agent",
                        "command": "my-local-agent-bin",
                        "args": ["--acp"],
                        "enabled": false
                    }
                }
            }
        });
        fs::write(
            &app_json_path,
            serde_json::to_string_pretty(&seeded_app_json).unwrap(),
        )
        .unwrap();

        let config_store = Arc::new(ConfigStore::new(app_json_path.clone()));
        let workspace_store = Arc::new(WorkspaceStore::new(base.join("workspaces.json")));
        let store = Arc::new(InfraExtStore::new(
            base.clone(),
            Arc::clone(&config_store),
            workspace_store,
            "1.0.12-test",
        ));
        let mut router = DaemonRouter::new();
        register_infra_ext_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(64);

        // 2. load_acp_json_config reads directly from app.json["acp_clients"]
        let loaded_raw = router
            .dispatch("load_acp_json_config", serde_json::json!({}), events.clone())
            .await
            .result
            .unwrap();
        let loaded_val: Value = serde_json::from_str(loaded_raw.as_str().unwrap()).unwrap();
        assert_eq!(loaded_val["acpClients"]["codex"]["name"], "Codex Custom");
        assert_eq!(
            loaded_val["acpClients"]["my-local-agent"]["command"],
            "my-local-agent-bin"
        );

        // 3. initialize_acp_clients loads runtime statuses and emits acp://requirements-changed
        let mut rx = events.subscribe();
        let init_res = router
            .dispatch("initialize_acp_clients", serde_json::json!({}), events.clone())
            .await;
        assert!(init_res.error.is_none());
        assert_eq!(init_res.result.unwrap(), Value::Null);
        let mut saw_init_evt = false;
        while let Ok(Ok(evt)) = tokio::time::timeout(Duration::from_millis(100), rx.recv()).await {
            if evt.event == "acp://requirements-changed" && evt.payload["action"] == "initialize" {
                saw_init_evt = true;
                break;
            }
        }
        assert!(saw_init_evt);

        // 4. get_acp_clients & list_acp_clients merge builtins + app.json overrides + live status
        let clients_val = router
            .dispatch("get_acp_clients", serde_json::json!({}), events.clone())
            .await
            .result
            .unwrap();
        let list_val = router
            .dispatch("list_acp_clients", serde_json::json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert_eq!(clients_val, list_val);

        let clients = clients_val.as_array().unwrap();
        // Builtin presets are present
        assert!(clients.iter().any(|c| c["id"] == "claude-code"));
        assert!(clients.iter().any(|c| c["id"] == "agy"));
        assert!(clients.iter().any(|c| c["id"] == "flint-freehand"));

        // Overridden builtin carries app.json fields and AcpClientInfo wire shape
        let codex = clients.iter().find(|c| c["id"] == "codex").unwrap();
        assert_eq!(codex["name"], "Codex Custom");
        assert_eq!(codex["command"], "codex-custom-bin");
        assert_eq!(codex["args"], serde_json::json!(["acp", "--fast"]));
        assert_eq!(codex["enabled"], true);
        assert_eq!(codex["readonly"], true);
        assert_eq!(codex["permissionMode"], "allow_once");
        assert_eq!(codex["status"], "configured");
        assert_eq!(codex["toolName"], "acp__codex__prompt");
        assert_eq!(codex["sessionCount"], 0);
        assert_eq!(codex["subagent"]["enabled"], true);
        assert_eq!(codex["subagent"]["description"], "Custom coding harness");
        assert_eq!(codex["subagent"]["bestFor"], "Deep refactors");

        // Custom client from app.json is included
        let custom = clients.iter().find(|c| c["id"] == "my-local-agent").unwrap();
        assert_eq!(custom["name"], "My Local Agent");
        assert_eq!(custom["enabled"], false);
        assert_eq!(custom["toolName"], "acp__my-local-agent__prompt");

        // 5. save_acp_json_config writes to BOTH config/app.json ("acp_clients") AND acp_config.json
        let updated_cfg = serde_json::json!({
            "acpClients": {
                "codex": {
                    "name": "Codex Synced",
                    "command": "codex",
                    "args": ["acp"],
                    "enabled": true,
                    "permissionMode": "ask"
                },
                "synced-agent": {
                    "name": "Synced Agent",
                    "command": "synced-bin",
                    "enabled": true
                }
            }
        });
        let save_res = router
            .dispatch(
                "save_acp_json_config",
                serde_json::json!({ "jsonConfig": updated_cfg.to_string() }),
                events.clone(),
            )
            .await;
        assert!(save_res.error.is_none());

        // Verify config/app.json on disk & in ConfigStore
        let app_disk: Value =
            serde_json::from_str(&fs::read_to_string(&app_json_path).unwrap()).unwrap();
        assert_eq!(app_disk["theme"], "dark");
        assert_eq!(
            app_disk["acp_clients"]["acpClients"]["codex"]["name"],
            "Codex Synced"
        );
        assert_eq!(
            app_disk["acp_clients"]["acpClients"]["synced-agent"]["command"],
            "synced-bin"
        );
        let from_store = config_store.get_path(Some("acp_clients")).await.unwrap();
        assert_eq!(
            from_store["acpClients"]["synced-agent"]["name"],
            "Synced Agent"
        );

        // Verify acp_config.json also synced
        let acp_file: Value =
            serde_json::from_str(&fs::read_to_string(store.acp_config_path()).unwrap()).unwrap();
        assert_eq!(acp_file["acpClients"]["codex"]["name"], "Codex Synced");

        // Verify probe_acp_client_requirements picks up synced-agent from app.json
        let probes = router
            .dispatch(
                "probe_acp_client_requirements",
                serde_json::json!({}),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert!(probes
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == "synced-agent"));

        // 6. get_acp_client_models reads data/acp_model_catalog_cache.json
        let cache_path = store.acp_model_catalog_cache_path();
        fs::create_dir_all(cache_path.parent().unwrap()).unwrap();
        let cache_json = serde_json::json!({
            "codex": [
                {
                    "id": "gpt-5.3-codex",
                    "name": "GPT-5.3 Codex",
                    "providerName": "OpenAI",
                    "description": "Fast coding model",
                    "supportedReasoningEfforts": ["low", "medium", "high"],
                    "contextWindow": 200000
                }
            ],
            "clients": {
                "synced-agent": {
                    "models": [
                        {
                            "modelId": "provider-a/synced-v1",
                            "name": "Synced V1",
                            "description": "Nested cache entry"
                        }
                    ]
                }
            }
        });
        fs::write(&cache_path, serde_json::to_string_pretty(&cache_json).unwrap()).unwrap();

        let codex_models = router
            .dispatch(
                "get_acp_client_models",
                serde_json::json!({ "request": { "clientId": "codex" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let codex_arr = codex_models.as_array().unwrap();
        assert_eq!(codex_arr.len(), 1);
        assert_eq!(codex_arr[0]["id"], "gpt-5.3-codex");
        assert_eq!(codex_arr[0]["modelId"], "gpt-5.3-codex");
        assert_eq!(codex_arr[0]["name"], "GPT-5.3 Codex");
        assert_eq!(codex_arr[0]["providerName"], "OpenAI");
        assert_eq!(codex_arr[0]["description"], "Fast coding model");
        assert_eq!(codex_arr[0]["contextWindow"], 200000);

        let nested_models = router
            .dispatch(
                "get_acp_client_models",
                serde_json::json!({ "request": { "clientId": "synced-agent" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let nested_arr = nested_models.as_array().unwrap();
        assert_eq!(nested_arr.len(), 1);
        assert_eq!(nested_arr[0]["id"], "provider-a/synced-v1");
        assert_eq!(nested_arr[0]["modelId"], "provider-a/synced-v1");
        assert_eq!(nested_arr[0]["providerName"], "provider-a");

        // Remote SSH workspaces return an explicit error matching Tauri
        let ssh_err = router
            .dispatch(
                "get_acp_client_models",
                serde_json::json!({
                    "request": { "clientId": "codex", "remoteConnectionId": "ssh-1" }
                }),
                events.clone(),
            )
            .await;
        assert!(ssh_err.error.is_some());

        // Live session models override cached catalog and reflect running status + sessionCount
        let _recorded = attach_mock_acp_duplex(&store, "codex", &events).await;
        let create_sess = router
            .dispatch(
                "create_acp_flow_session",
                serde_json::json!({
                    "request": { "clientId": "codex", "workspacePath": base.to_string_lossy() }
                }),
                events.clone(),
            )
            .await;
        assert!(create_sess.error.is_none());

        let live_models = router
            .dispatch(
                "get_acp_client_models",
                serde_json::json!({ "request": { "clientId": "codex" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let live_arr = live_models.as_array().unwrap();
        assert_eq!(live_arr.len(), 2);
        assert_eq!(live_arr[0]["modelId"], "mock-sonnet");
        assert_eq!(live_arr[1]["modelId"], "mock-opus");

        let running_clients = router
            .dispatch("get_acp_clients", serde_json::json!({}), events.clone())
            .await
            .result
            .unwrap();
        let running_codex = running_clients
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"] == "codex")
            .unwrap();
        assert_eq!(running_codex["status"], "running");
        assert_eq!(running_codex["sessionCount"], 1);

        store.shutdown_all().await;
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn windows_clipboard_script_uses_utf8_and_parses_is_cut_and_unicode_paths() {
        assert!(WINDOWS_CLIPBOARD_PS_SCRIPT.starts_with(
            "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;"
        ));
        assert!(WINDOWS_CLIPBOARD_PS_SCRIPT.contains("Preferred DropEffect"));

        let (cut_files, is_cut) = parse_windows_clipboard_output(
            "IS_CUT=1\r\nC:\\Users\\测试\\文档.txt\r\nC:\\项目\\代码.rs\r\n",
        );
        assert!(is_cut);
        assert_eq!(
            cut_files,
            vec![
                "C:\\Users\\测试\\文档.txt".to_string(),
                "C:\\项目\\代码.rs".to_string()
            ]
        );

        let (copy_files, is_cut_copy) =
            parse_windows_clipboard_output("IS_CUT=0\nC:\\Users\\demo\\file.txt\n");
        assert!(!is_cut_copy);
        assert_eq!(copy_files, vec!["C:\\Users\\demo\\file.txt".to_string()]);
    }

    #[tokio::test]
    async fn file_watcher_handles_renames_case_insensitive_prefixes_and_preserves_recursive() {
        let (base, store, router, events) = build_test_harness("watch-parity");
        let ws = base.join("MyWorkspace");
        fs::create_dir_all(ws.join("sub")).unwrap();

        // 1. Register recursive watch, then re-register non-recursive watch: recursive must stick.
        let r1 = router
            .dispatch(
                "start_file_watch",
                serde_json::json!({
                    "request": { "path": ws.to_string_lossy(), "recursive": true }
                }),
                events.clone(),
            )
            .await;
        assert!(r1.error.is_none());

        let r2 = router
            .dispatch(
                "start_file_watch",
                serde_json::json!({
                    "request": { "path": ws.to_string_lossy(), "recursive": false }
                }),
                events.clone(),
            )
            .await;
        assert!(r2.error.is_none());

        {
            let guard = store.file_watch.lock().await;
            assert_eq!(guard.watches.len(), 1);
            let entry = guard.watches.values().next().unwrap();
            assert!(
                entry.recursive,
                "non-recursive re-registration must not downgrade an existing recursive watch"
            );
        }

        // 2. Rename event kinds & 2-path rename payload emission.
        assert_eq!(
            convert_notify_event_kind(&NotifyEventKind::Modify(ModifyKind::Name(
                RenameMode::Both
            ))),
            Some("rename")
        );
        assert_eq!(
            convert_notify_event_kind(&NotifyEventKind::Modify(ModifyKind::Name(
                RenameMode::From
            ))),
            Some("remove")
        );
        assert_eq!(
            convert_notify_event_kind(&NotifyEventKind::Modify(ModifyKind::Name(
                RenameMode::To
            ))),
            Some("create")
        );

        let watches = store.file_watch.lock().await.watches.clone();
        let rename_event = NotifyEvent {
            kind: NotifyEventKind::Modify(ModifyKind::Name(RenameMode::Both)),
            paths: vec![ws.join("old.txt"), ws.join("new.txt")],
            attrs: Default::default(),
        };
        let payloads = convert_notify_event_to_payloads(&rename_event, &watches, 1234);
        assert_eq!(payloads.len(), 1);
        assert_eq!(payloads[0].1, "rename");
        assert_eq!(payloads[0].2["kind"], "rename");
        assert!(payloads[0].2["from"]
            .as_str()
            .unwrap()
            .ends_with("old.txt"));
        assert!(payloads[0].2["to"].as_str().unwrap().ends_with("new.txt"));
        assert_eq!(payloads[0].2["path"], payloads[0].2["to"]);

        // 3. Case-insensitive prefix projection (Windows semantics).
        let mixed_case_root = ws.to_string_lossy().to_lowercase();
        let mut ci_watches = HashMap::new();
        ci_watches.insert(
            "k".to_string(),
            FileWatchEntry {
                path: ws.to_string_lossy().into_owned(),
                recursive: true,
                backend_root: ws.clone(),
            },
        );
        let mismatched_event_path = PathBuf::from(mixed_case_root).join("sub").join("Note.md");
        let projected =
            project_watched_event_path_with_case(&mismatched_event_path, &ci_watches, true);
        assert!(
            projected.is_some(),
            "case-insensitive prefix matching must not drop events when casing differs"
        );
        let (display, rel) = projected.unwrap();
        assert!(display.ends_with("Note.md"));
        assert_eq!(rel, PathBuf::from("sub").join("Note.md"));

        store.shutdown_all().await;
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn staged_update_matching_or_older_than_installed_tag_is_pruned() {
        let base = std::env::temp_dir().join(format!("flint_staged_prune_{}", Uuid::new_v4()));
        let install_dir = base.join("app");
        let version_dir = install_dir
            .join("resources")
            .join("web-ui")
            .join("dist");
        let stage_dir = base.join("updates").join("staged");
        fs::create_dir_all(&version_dir).unwrap();
        fs::create_dir_all(&stage_dir).unwrap();

        fs::write(
            version_dir.join("version.json"),
            r#"{"version":"1.2.0","releaseTag":"v1.2.0-preview.20261219-2","gitCommit":"dc65632"}"#,
        )
        .unwrap();

        let write_staged = |tag: &str| {
            fs::create_dir_all(&stage_dir).unwrap();
            let exe = stage_dir.join("Flint-Electron-win-x64-setup.exe");
            fs::write(&exe, b"MZdummy").unwrap();
            let manifest = serde_json::json!({
                "stageDir": stage_dir.to_string_lossy(),
                "source": "github",
                "releaseTag": tag,
                "binarySha256": "a".repeat(64),
                "binaryBytes": 7,
                "assetName": "Flint-Electron-win-x64-setup.exe",
                "assetPath": exe.to_string_lossy(),
                "checksumVerified": true,
            });
            fs::write(stage_dir.join("staged-update.json"), manifest.to_string()).unwrap();
        };

        // Same version staged after upgrade -> pruned automatically, update_available = false
        write_staged("v1.2.0-preview.20261219-2");
        let state = AppUpdateRuntimeState::new("1.2.0", install_dir.to_string_lossy().into_owned(), &base);
        assert_eq!(state.installed_release_tag.as_deref(), Some("v1.2.0-preview.20261219-2"));
        assert!(state.staged.is_none());
        assert!(!state.update_available);
        assert!(!stage_dir.exists());

        // Older version staged -> pruned automatically
        write_staged("v1.2.0-preview.20261219-1");
        let state_older = AppUpdateRuntimeState::new("1.2.0", install_dir.to_string_lossy().into_owned(), &base);
        assert!(state_older.staged.is_none());
        assert!(!state_older.update_available);

        // Newer version staged -> preserved
        write_staged("v1.2.0-preview.20261219-3");
        let state_newer = AppUpdateRuntimeState::new("1.2.0", install_dir.to_string_lossy().into_owned(), &base);
        assert!(state_newer.staged.is_some());
        assert!(state_newer.update_available);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn untagged_build_prunes_already_installed_staged_update_and_reads_applied_receipt() {
        let base = std::env::temp_dir().join(format!("flint_staged_untagged_{}", Uuid::new_v4()));
        let install_dir = base.join("app");
        let version_dir = install_dir
            .join("resources")
            .join("web-ui")
            .join("dist");
        let updates_dir = base.join("updates");
        let stage_dir = updates_dir.join("staged");
        fs::create_dir_all(&version_dir).unwrap();

        // Packaged build whose version.json omits releaseTag (bare semver "1.3.5").
        fs::write(
            version_dir.join("version.json"),
            r#"{"name":"Flint","version":"1.3.5","buildEnv":"production"}"#,
        )
        .unwrap();

        let write_staged = |tag: &str| {
            fs::create_dir_all(&stage_dir).unwrap();
            let exe = stage_dir.join("Flint-Electron-win-x64-20261228-1-setup.exe");
            fs::write(&exe, b"MZdummy").unwrap();
            let manifest = serde_json::json!({
                "stageDir": stage_dir.to_string_lossy(),
                "source": "github",
                "releaseTag": tag,
                "binarySha256": "a".repeat(64),
                "binaryBytes": 7,
                "assetName": "Flint-Electron-win-x64-20261228-1-setup.exe",
                "assetPath": exe.to_string_lossy(),
                "checksumVerified": true,
            });
            fs::write(stage_dir.join("staged-update.json"), manifest.to_string()).unwrap();
        };

        // 1) After upgrading to 1.3.5 (from v1.3.5-preview.20261228-1), leftover staged preview
        //    must be pruned instead of looping into "Restart & Update".
        write_staged("v1.3.5-preview.20261228-1");
        let state = AppUpdateRuntimeState::new("1.3.5", install_dir.to_string_lossy().into_owned(), &base);
        assert!(state.staged.is_none());
        assert!(!state.update_available);
        assert!(!stage_dir.exists());

        // 2) Staged newer base version (1.3.6-preview) must still be preserved.
        write_staged("v1.3.6-preview.20261229-1");
        let state_newer = AppUpdateRuntimeState::new("1.3.5", install_dir.to_string_lossy().into_owned(), &base);
        assert!(state_newer.staged.is_some());
        assert!(state_newer.update_available);
        let _ = fs::remove_dir_all(&stage_dir);

        // 3) Applied-update receipt written by the handoff waiter restores exact installed tag
        //    so subsequent same-base previews (20261228-2) are detected as newer while 20261228-1 is pruned.
        fs::write(
            updates_dir.join("applied-update.json"),
            serde_json::json!({
                "releaseTag": "v1.3.5-preview.20261228-1",
                "installDir": install_dir.to_string_lossy(),
                "appliedAtUtc": "2026-12-27T19:45:25Z",
            })
            .to_string(),
        )
        .unwrap();
        write_staged("v1.3.5-preview.20261228-2");
        let state_with_receipt =
            AppUpdateRuntimeState::new("1.3.5", install_dir.to_string_lossy().into_owned(), &base);
        assert_eq!(
            state_with_receipt.installed_release_tag.as_deref(),
            Some("v1.3.5-preview.20261228-1")
        );
        assert!(state_with_receipt.is_newer_tag("v1.3.5-preview.20261228-2"));
        assert!(!state_with_receipt.is_newer_tag("v1.3.5-preview.20261228-1"));
        assert!(state_with_receipt.staged.is_some());
        let _ = fs::remove_dir_all(&stage_dir);

        // 4) macOS .app bundle receipt matches daemon's resolved .app/Contents install_dir.
        assert_eq!(
            normalize_install_dir_for_compare("/Applications/Flint.app"),
            normalize_install_dir_for_compare("/Applications/Flint.app/Contents")
        );

        // 5) Stale receipt from an older base version (1.3.5) is ignored and pruned on 1.3.6.
        let state_upgraded =
            AppUpdateRuntimeState::new("1.3.6", install_dir.to_string_lossy().into_owned(), &base);
        assert!(state_upgraded.installed_release_tag.is_none());
        assert!(!updates_dir.join("applied-update.json").exists());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn electron_download_candidates_prefer_site_mirror_with_github_fallback() {
        let release = RemoteReleaseInfoDto {
            tag_name: "v1.2.0-preview.20261219-2".to_string(),
            name: "Flint".to_string(),
            body: String::new(),
            html_url: "https://github.com/YunMengXue42/flint/releases/tag/v1.2.0-preview.20261219-2".to_string(),
            published_at: None,
            prerelease: true,
            asset_name: "Flint-Electron-win-x64-20261219-2-setup.exe".to_string(),
            asset_url: "https://github.com/YunMengXue42/flint/releases/download/v1.2.0-preview.20261219-2/Flint-Electron-win-x64-20261219-2-setup.exe".to_string(),
            asset_size: 100,
            checksums_url: Some("https://github.com/YunMengXue42/flint/releases/download/v1.2.0-preview.20261219-2/SHA256SUMS.txt".to_string()),
            alternative_asset_names: Vec::new(),
        };
        let urls = build_electron_asset_download_candidates(&release, Some("https://leiyuyun.com/dl/"));
        assert_eq!(
            urls,
            vec![
                "https://leiyuyun.com/dl/v1.2.0-preview.20261219-2/Flint-Electron-win-x64-20261219-2-setup.exe".to_string(),
                release.asset_url.clone(),
            ]
        );
        assert_eq!(
            build_electron_asset_download_candidates(&release, None),
            vec![release.asset_url.clone()]
        );
        assert!(resolve_update_mirror_base("http://127.0.0.1:9999", DEFAULT_APP_UPDATE_REPO).is_none());
        assert_eq!(
            resolve_update_mirror_base(DEFAULT_GITHUB_API_BASE, DEFAULT_APP_UPDATE_REPO).as_deref(),
            Some(DEFAULT_APP_UPDATE_MIRROR_BASE)
        );
        assert!(resolve_update_mirror_base(DEFAULT_GITHUB_API_BASE, "other/fork").is_none());
    }

    #[tokio::test]
    async fn update_download_falls_back_from_broken_mirror_to_github_asset() {
        use sha2::Digest;

        let (base, store, _router, events) = build_test_harness("mirror-fb");
        let stage_root = base.join("updates");
        fs::create_dir_all(&stage_root).unwrap();

        let asset_name = "Flint-Electron-win-x64-20261219-2-setup.exe";
        let mut payload = vec![b'M', b'Z'];
        payload.extend_from_slice(&vec![0x42u8; 2048]);
        let expected_sha = format!("{:x}", Sha256::digest(&payload));
        let sums_body = format!("{expected_sha}  {asset_name}\n");
        let tag = "v1.2.0-preview.20261219-2";

        let app = axum::Router::new()
            .route(
                &format!("/dl/{tag}/{asset_name}"),
                axum::routing::get(|| async { axum::http::StatusCode::BAD_GATEWAY }),
            )
            .route(
                &format!("/gh/{tag}/{asset_name}"),
                axum::routing::get({
                    let payload = payload.clone();
                    move || {
                        let payload = payload.clone();
                        async move { payload }
                    }
                }),
            )
            .route(
                &format!("/gh/{tag}/SHA256SUMS.txt"),
                axum::routing::get({
                    let sums_body = sums_body.clone();
                    move || {
                        let sums_body = sums_body.clone();
                        async move { sums_body }
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let release = RemoteReleaseInfoDto {
            tag_name: tag.to_string(),
            name: "Flint".to_string(),
            body: String::new(),
            html_url: format!("http://{addr}/releases/{tag}"),
            published_at: None,
            prerelease: true,
            asset_name: asset_name.to_string(),
            asset_url: format!("http://{addr}/gh/{tag}/{asset_name}"),
            asset_size: payload.len() as u64,
            checksums_url: Some(format!("http://{addr}/gh/{tag}/SHA256SUMS.txt")),
            alternative_asset_names: Vec::new(),
        };
        let mirror = format!("http://{addr}/dl");
        let _ = store.app_update.lock().await;
        let staged = download_verify_and_stage_electron_update_with_mirror(
            &store,
            &events,
            &stage_root,
            &release,
            "1.2.0",
            Some(&mirror),
        )
        .await
        .expect("mirror 502 should fall back cleanly to GitHub asset URL");
        server.abort();

        assert_eq!(staged["binarySha256"].as_str(), Some(expected_sha.as_str()));
        assert_eq!(staged["binaryBytes"].as_u64(), Some(payload.len() as u64));
        store.shutdown_all().await;
        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn apply_restart_recheck_falls_back_to_mirror_checksums_when_github_fails() {
        let tag = "v1.2.0-preview.20261223-1";
        let asset_name = if cfg!(target_os = "macos") {
            if cfg!(target_arch = "aarch64") {
                "Flint-1.2.0-mac-arm64.dmg"
            } else {
                "Flint-1.2.0-mac-x64.dmg"
            }
        } else if cfg!(target_os = "linux") {
            if cfg!(target_arch = "aarch64") {
                "Flint-Electron-linux-arm64-20261223-1.AppImage"
            } else {
                "Flint-Electron-linux-x64-20261223-1.AppImage"
            }
        } else {
            "Flint-Electron-win-x64-20261223-1-setup.exe"
        };
        let expected_sha = "b".repeat(64);
        let sums_body = format!("{expected_sha}  {asset_name}\n");
        let checksum_file = if cfg!(target_os = "macos") {
            "Flint-macOS-SHA256SUMS.txt"
        } else {
            "SHA256SUMS.txt"
        };

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://{addr}");
        let releases_payload = serde_json::json!([
            {
                "tag_name": tag,
                "name": format!("Flint {tag}"),
                "body": "",
                "html_url": format!("https://github.com/{DEFAULT_APP_UPDATE_REPO}/releases/tag/{tag}"),
                "prerelease": true,
                "draft": false,
                "assets": [
                    {
                        "name": asset_name,
                        "size": 1024,
                        "browser_download_url": format!("{base_url}/gh/{tag}/{asset_name}")
                    },
                    {
                        "name": checksum_file,
                        "size": sums_body.len(),
                        "browser_download_url": format!("{base_url}/gh/{tag}/{checksum_file}")
                    }
                ]
            }
        ]);

        let app = axum::Router::new()
            .route(
                &format!("/repos/{DEFAULT_APP_UPDATE_REPO}/releases"),
                axum::routing::get({
                    let releases_payload = releases_payload.clone();
                    move || {
                        let releases_payload = releases_payload.clone();
                        async move { axum::Json(releases_payload) }
                    }
                }),
            )
            .route(
                &format!("/gh/{tag}/{checksum_file}"),
                axum::routing::get(|| async { axum::http::StatusCode::BAD_GATEWAY }),
            )
            .route(
                &format!("/dl/{tag}/{checksum_file}"),
                axum::routing::get({
                    let sums_body = sums_body.clone();
                    move || {
                        let sums_body = sums_body.clone();
                        async move { sums_body }
                    }
                }),
            );
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mirror_base = format!("{base_url}/dl");
        let digest = refetch_staged_publisher_digest_with_mirror(
            &base_url,
            DEFAULT_APP_UPDATE_REPO,
            "1.2.0",
            tag,
            asset_name,
            false,
            Some(&mirror_base),
        )
        .await
        .expect("restart recheck should fall back to mirror checksums when GitHub returns 502");
        server.abort();

        assert_eq!(digest, expected_sha);
    }

    #[test]
    fn releases_mirror_url_routing_respects_default_repo_and_api_base() {
        assert_eq!(
            resolve_update_releases_mirror_url(DEFAULT_GITHUB_API_BASE, DEFAULT_APP_UPDATE_REPO)
                .as_deref(),
            Some(DEFAULT_APP_UPDATE_RELEASES_MIRROR_URL)
        );
        assert!(
            resolve_update_releases_mirror_url("http://127.0.0.1:9999", DEFAULT_APP_UPDATE_REPO)
                .is_none()
        );
        assert!(resolve_update_releases_mirror_url(DEFAULT_GITHUB_API_BASE, "other/fork").is_none());
    }

    fn host_platform_test_asset_name(tag: &str) -> String {
        let version = tag.trim_start_matches('v');
        match (std::env::consts::OS, std::env::consts::ARCH) {
            ("windows", "x86_64") => format!("Flint-{version}-x64-setup.exe"),
            ("windows", "aarch64") => format!("Flint-{version}-arm64-setup.exe"),
            ("macos", "aarch64") => format!("Flint-{version}-mac-arm64.dmg"),
            ("macos", "x86_64") => format!("Flint-{version}-mac-x64.dmg"),
            ("linux", "x86_64") => format!("Flint-{version}-x64.AppImage"),
            ("linux", "aarch64") => format!("Flint-{version}-arm64.AppImage"),
            _ => format!("Flint-{version}-x64-setup.exe"),
        }
    }

    #[tokio::test]
    async fn fetch_release_prefers_site_mirror_when_github_is_rate_limited() {
        let tag = "v1.2.0-preview.20261221-9";
        let asset_name = host_platform_test_asset_name(tag);
        let checksum_name = if std::env::consts::OS == "macos" {
            "Flint-macOS-SHA256SUMS.txt"
        } else {
            "SHA256SUMS.txt"
        };
        let gh_asset_url = format!(
            "https://github.com/YunMengXue42/flint/releases/download/{tag}/{asset_name}"
        );
        let gh_checksum_url = format!(
            "https://github.com/YunMengXue42/flint/releases/download/{tag}/{checksum_name}"
        );
        let mirror_payload = serde_json::json!({
            "source": "github",
            "releases": [{
                "tag": tag,
                "name": format!("Flint {tag}"),
                "publishedAt": "2026-12-21T10:00:00Z",
                "prerelease": true,
                "htmlUrl": format!("https://github.com/YunMengXue42/flint/releases/tag/{tag}"),
                "highlights": ["Fix 403 rate-limit fallback"],
                "assets": [
                    {
                        "name": asset_name,
                        "size": 123456,
                        "edgeUrl": format!("/dl/{tag}/{asset_name}"),
                        "githubUrl": gh_asset_url,
                    },
                    {
                        "name": checksum_name,
                        "size": 223,
                        "edgeUrl": format!("/dl/{tag}/{checksum_name}"),
                        "githubUrl": gh_checksum_url,
                    }
                ]
            }]
        });

        let app = axum::Router::new()
            .route(
                "/api/releases",
                axum::routing::get({
                    let payload = mirror_payload.clone();
                    move || {
                        let payload = payload.clone();
                        async move { axum::Json(payload) }
                    }
                }),
            )
            .route(
                "/repos/YunMengXue42/flint/releases",
                axum::routing::get(|| async {
                    (
                        axum::http::StatusCode::FORBIDDEN,
                        [("x-ratelimit-remaining", "0")],
                        r#"{"message":"API rate limit exceeded"}"#,
                    )
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mirror_url = format!("http://{addr}/api/releases");
        let api_base = format!("http://{addr}");
        let release = fetch_github_release_for_tag_with_mirror(
            &api_base,
            DEFAULT_APP_UPDATE_REPO,
            "1.2.0",
            None,
            false,
            Some(&mirror_url),
        )
        .await
        .expect("mirror should succeed even when GitHub returns 403")
        .expect("matching host release should be selected from mirror");
        server.abort();

        assert_eq!(release.tag_name, tag);
        assert_eq!(release.asset_name, asset_name);
        assert_eq!(release.asset_url, gh_asset_url);
        assert_eq!(release.checksums_url.as_deref(), Some(gh_checksum_url.as_str()));
        assert!(release.body.contains("Fix 403 rate-limit fallback"));
    }

    #[tokio::test]
    async fn fetch_release_falls_back_to_github_when_site_mirror_is_unavailable() {
        let tag = "v1.2.0-preview.20261221-10";
        let asset_name = host_platform_test_asset_name(tag);
        let gh_payload = serde_json::json!([{
            "tag_name": tag,
            "name": format!("Flint {tag}"),
            "body": "Direct GitHub release",
            "html_url": format!("https://github.com/YunMengXue42/flint/releases/tag/{tag}"),
            "published_at": "2026-12-21T10:05:00Z",
            "draft": false,
            "prerelease": true,
            "assets": [{
                "name": asset_name,
                "browser_download_url": format!("https://github.com/YunMengXue42/flint/releases/download/{tag}/{asset_name}"),
                "size": 654321
            }]
        }]);

        let app = axum::Router::new()
            .route(
                "/api/releases",
                axum::routing::get(|| async { axum::http::StatusCode::BAD_GATEWAY }),
            )
            .route(
                "/repos/YunMengXue42/flint/releases",
                axum::routing::get({
                    let payload = gh_payload.clone();
                    move || {
                        let payload = payload.clone();
                        async move { axum::Json(payload) }
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mirror_url = format!("http://{addr}/api/releases");
        let api_base = format!("http://{addr}");
        let release = fetch_github_release_for_tag_with_mirror(
            &api_base,
            DEFAULT_APP_UPDATE_REPO,
            "1.2.0",
            None,
            false,
            Some(&mirror_url),
        )
        .await
        .expect("should fall back cleanly to GitHub when mirror returns 502")
        .expect("matching release should be selected from GitHub");
        server.abort();

        assert_eq!(release.tag_name, tag);
        assert_eq!(release.asset_name, asset_name);
    }

    #[tokio::test]
    async fn fetch_release_reports_friendly_rate_limit_message_on_github_403() {
        let app = axum::Router::new()
            .route(
                "/api/releases",
                axum::routing::get(|| async { axum::http::StatusCode::SERVICE_UNAVAILABLE }),
            )
            .route(
                "/repos/YunMengXue42/flint/releases",
                axum::routing::get(|| async {
                    (
                        axum::http::StatusCode::FORBIDDEN,
                        [("x-ratelimit-remaining", "0")],
                        r#"{"message":"API rate limit exceeded for 1.2.3.4."}"#,
                    )
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mirror_url = format!("http://{addr}/api/releases");
        let api_base = format!("http://{addr}");
        let err = fetch_github_release_for_tag_with_mirror(
            &api_base,
            DEFAULT_APP_UPDATE_REPO,
            "1.2.0",
            None,
            false,
            Some(&mirror_url),
        )
        .await
        .expect_err("both sources failing should surface an error");
        server.abort();

        assert!(err.contains("rate limit"), "unexpected error: {err}");
        assert!(err.contains("https://leiyuyun.com"), "unexpected error: {err}");
    }

    #[tokio::test]
    async fn reset_workspace_persona_files_preserves_memory_md_and_resets_only_persona_whitelist() {
        let (base, _store, router, bus) = build_test_harness("reset-persona-memory-sentinel");
        let ws_root = base.join("assistant-ws");
        fs::create_dir_all(&ws_root).unwrap();

        let sentinel_memory = "# MEMORY\n\n- 长期记忆哨兵：不可在重置人设时被删除或改写（UTF-8 & 二进制精确一致）\n";
        let custom_notes = "untouched workspace note\n";
        fs::write(ws_root.join("SOUL.md"), "# Custom Soul\n").unwrap();
        fs::write(ws_root.join("IDENTITY.md"), "# Custom Identity\n").unwrap();
        fs::write(ws_root.join("USER.md"), "# Custom User\n").unwrap();
        fs::write(ws_root.join("MEMORY.md"), sentinel_memory).unwrap();
        fs::write(ws_root.join("notes.txt"), custom_notes).unwrap();

        let mut rx = bus.subscribe();
        let res = router
            .dispatch(
                "reset_workspace_persona_files",
                serde_json::json!({
                    "request": {
                        "workspacePath": ws_root.to_string_lossy().to_string(),
                    }
                }),
                bus.clone(),
            )
            .await;
        assert!(res.error.is_none(), "reset_workspace_persona_files failed: {:?}", res.error);

        // 仅白名单内的人设模板文件被恢复或清空
        let soul = fs::read_to_string(ws_root.join("SOUL.md")).unwrap();
        let identity = fs::read_to_string(ws_root.join("IDENTITY.md")).unwrap();
        assert!(soul.starts_with("# SOUL\n"), "SOUL.md should be reset: {soul}");
        assert!(identity.starts_with("# IDENTITY\n"), "IDENTITY.md should be reset: {identity}");
        assert!(!ws_root.join("USER.md").exists(), "USER.md should be cleared");

        // MEMORY.md 与无关工作区文件必须逐字节原样完好
        assert_eq!(
            fs::read(ws_root.join("MEMORY.md")).unwrap(),
            sentinel_memory.as_bytes(),
            "MEMORY.md must never be deleted or modified when resetting persona files"
        );
        assert_eq!(fs::read_to_string(ws_root.join("notes.txt")).unwrap(), custom_notes);

        let evt = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("expected workspace://persona-reset event")
            .unwrap();
        assert_eq!(evt.event, "workspace://persona-reset");

        // 当 USER.md 无法被删除（例如是目录）时必须显式报错，不可静默忽略
        fs::create_dir_all(ws_root.join("USER.md")).unwrap();
        let err_res = router
            .dispatch(
                "reset_workspace_persona_files",
                serde_json::json!({
                    "request": {
                        "workspacePath": ws_root.to_string_lossy().to_string(),
                    }
                }),
                bus.clone(),
            )
            .await;
        assert!(
            err_res.error.is_some(),
            "failing to clear USER.md must surface an error instead of silently succeeding"
        );
        assert_eq!(
            fs::read(ws_root.join("MEMORY.md")).unwrap(),
            sentinel_memory.as_bytes(),
            "MEMORY.md must remain intact even when USER.md reset fails"
        );

        let _ = fs::remove_dir_all(base);
    }

    #[tokio::test]
    async fn reset_workspace_persona_files_rejects_unknown_workspace_id_without_touching_active_workspace() {
        let (base, store, router, bus) = build_test_harness("reset-persona-strict-ws-id");
        let active_root = base.join("active-assistant-a");
        fs::create_dir_all(&active_root).unwrap();

        let original_soul = "# Active Assistant A Soul\n";
        let original_user = "# Active Assistant A User\n";
        let original_memory = "# Active Assistant A Memory\n";
        fs::write(active_root.join("SOUL.md"), original_soul).unwrap();
        fs::write(active_root.join("USER.md"), original_user).unwrap();
        fs::write(active_root.join("MEMORY.md"), original_memory).unwrap();

        // 注册并激活工作区 A
        let ws_a = store
            .workspace_store
            .open_path(&active_root.to_string_lossy())
            .await
            .unwrap();
        store
            .workspace_store
            .set_active(&ws_a.id)
            .await
            .unwrap();

        // 传入不存在的 workspaceId="missing-b"，必须显式报错且绝不能回退重置活跃工作区 A
        let res = router
            .dispatch(
                "reset_workspace_persona_files",
                serde_json::json!({
                    "request": {
                        "workspaceId": "missing-b",
                    }
                }),
                bus.clone(),
            )
            .await;
        assert!(
            res.error.is_some(),
            "unknown explicit workspaceId must fail instead of falling back to active workspace"
        );
        assert_eq!(fs::read_to_string(active_root.join("SOUL.md")).unwrap(), original_soul);
        assert_eq!(fs::read_to_string(active_root.join("USER.md")).unwrap(), original_user);
        assert_eq!(fs::read_to_string(active_root.join("MEMORY.md")).unwrap(), original_memory);

        // 既不传 workspaceId 也不传 workspacePath 时同样必须报错，绝不隐式回退到活跃工作区
        let empty_res = router
            .dispatch(
                "reset_workspace_persona_files",
                serde_json::json!({ "request": {} }),
                bus,
            )
            .await;
        assert!(empty_res.error.is_some(), "missing target must fail for destructive reset");
        assert_eq!(fs::read_to_string(active_root.join("SOUL.md")).unwrap(), original_soul);

        let _ = fs::remove_dir_all(base);
    }

    #[tokio::test]
    async fn reset_workspace_persona_files_unlinks_hardlink_and_symlink_aliases_without_mutating_memory_md() {
        let (base, _store, router, bus) = build_test_harness("reset-persona-link-isolation");
        let ws_root = base.join("assistant-alias-ws");
        fs::create_dir_all(&ws_root).unwrap();

        let sentinel_memory = "# MEMORY\n\nDO NOT TRUNCATE VIA HARDLINK OR SYMLINK ALIAS!\n";
        let memory_path = ws_root.join("MEMORY.md");
        fs::write(&memory_path, sentinel_memory).unwrap();

        // 构造 SOUL.md 作为 MEMORY.md 的硬链接别名
        fs::hard_link(&memory_path, ws_root.join("SOUL.md")).unwrap();

        // 在 Unix 上构造 IDENTITY.md 作为 MEMORY.md 的软链接别名（Windows 非提权环境则同样构造硬链接）
        #[cfg(unix)]
        std::os::unix::fs::symlink(&memory_path, ws_root.join("IDENTITY.md")).unwrap();
        #[cfg(not(unix))]
        fs::hard_link(&memory_path, ws_root.join("IDENTITY.md")).unwrap();

        // 构造 USER.md 作为 MEMORY.md 的硬链接，验证清除 USER.md 也绝不损坏 MEMORY.md
        fs::hard_link(&memory_path, ws_root.join("USER.md")).unwrap();

        let res = router
            .dispatch(
                "reset_workspace_persona_files",
                serde_json::json!({
                    "request": {
                        "workspacePath": ws_root.to_string_lossy().to_string(),
                    }
                }),
                bus,
            )
            .await;
        assert!(res.error.is_none(), "reset_workspace_persona_files failed: {:?}", res.error);

        // SOUL.md / IDENTITY.md 已替换为独立的新默认模板文件，USER.md 已解绑
        assert!(fs::read_to_string(ws_root.join("SOUL.md")).unwrap().starts_with("# SOUL\n"));
        assert!(fs::read_to_string(ws_root.join("IDENTITY.md")).unwrap().starts_with("# IDENTITY\n"));
        assert!(fs::symlink_metadata(ws_root.join("USER.md")).is_err());

        // MEMORY.md 原文件逐字节完好无损！
        assert_eq!(
            fs::read(&memory_path).unwrap(),
            sentinel_memory.as_bytes(),
            "MEMORY.md must stay byte-identical when persona paths were hardlinks or symlinks to it"
        );

        let _ = fs::remove_dir_all(base);
    }
}

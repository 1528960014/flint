//! Remote SSH, Remote Connect / Account Devices, Outbound Dispatch, Voice Input,
//! Sparks 2.0 Runtime, Desktop Cards, Computer Use / Slipwing, Fingerprint Browser,
//! and Peer Host command pack for `flint-daemon`.
//!
//! Zero-Tauri, host-agnostic JSON-RPC 2.0 handlers using only workspace crates
//! already declared in `flint-daemon-rpc`.

#[path = "dispatch_runtime.rs"]
mod dispatch_runtime;

#[path = "voice_input_runtime.rs"]
pub mod voice_input_runtime;

use crate::acp_bridge::DaemonAcpBridge;
use crate::chat_ai::{BoundedLruMap, BoundedLruSet};
use crate::config::{atomic_write_json, unwrap_request, ConfigStore};
use crate::extensions::ExtensionsStore;
use crate::fingerprint_browser_runtime::DaemonFingerprintBrowserRuntime;
use crate::flint_native::FlintNativeStore;
use crate::relay_bridge::{DaemonRelayBridge, RELAY_SESSION_READY_EVENT};
use crate::slipwing_runtime::{DaemonSlipwingRuntime, SlipwingStatusPayload};
use crate::spark_bus_runtime::SparkBusRuntime;
use crate::spark_runtime_bridge::{
    DaemonSparkRuntimeBridge, SparkAiChatMessageInput, SparkAiChatParams, SparkAiCompleteParams,
    SparkWorkerCallContext,
};
use crate::workspace::WorkspaceStore;
use crate::{DaemonEventBus, DaemonRouter};
use chrono::Utc;
use flint_memory2::sha256_hex;
use flint_spark_runtime::model::{NpmDep, SparkPermissions};
use flint_spark_runtime::{SparkDbManager, SparkSqlValue};
use openbitfun_core::service::fingerprint_browser::{BrowserEngineKind, FingerprintProfileUpsert, LaunchMode};
use openbitfun_core::service::remote_connect::{
    device, ConnectionMethod as RemoteConnectionMethod,
};
use openbitfun_core::util::process_manager;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
#[cfg(test)]
use std::net::TcpListener;
use std::net::UdpSocket;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, RwLock as StdRwLock, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::{oneshot, Mutex};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use voice_input_runtime::{DaemonVoiceInputRuntime, VoiceVocabTerm};

// ============================================================================
// Event Constants
// ============================================================================

pub const DESKTOP_CARD_CHANGED_EVENT: &str = "desktop-card://changed";
pub const DESKTOP_CARD_STATE_EVENT: &str = "desktop-card://state";
pub use crate::fingerprint_browser_runtime::FINGERPRINT_BROWSER_PROGRESS_EVENT;
pub const SPARKS_CHANGED_EVENT: &str = "flint://sparks-changed";
pub const SPARK_CREATED_EVENT: &str = "spark-created";
pub const SPARK_UPDATED_EVENT: &str = "spark-updated";
pub const SPARK_DELETED_EVENT: &str = "spark-deleted";
pub const SPARK_RECOMPILED_EVENT: &str = "spark-recompiled";
pub const SPARK_WORKER_RESTARTED_EVENT: &str = "spark-worker-restarted";
pub const SPARK_WORKER_STOPPED_EVENT: &str = "spark-worker-stopped";
pub const SPARK_AI_STREAM_EVENT: &str = "spark://ai-stream";
pub const SPARK_PIP_CHANGED_EVENT: &str = "flint://spark-pip-changed";
pub const REMOTE_CONNECT_STATUS_EVENT: &str = "remote-connect://status-changed";
pub const DISPATCH_JOB_UPDATED_EVENT: &str = "dispatch://job-updated";
pub use voice_input_runtime::VOICE_PREPARATION_PROGRESS_EVENT;

const VOICE_MAX_TERMS: usize = 300;
const VOICE_MAX_TERM_LEN: usize = 64;
const VOICE_MAX_ALIASES: usize = 10;
const DISPATCH_TRANSCRIPT_MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_CANCELLED_TRANSFERS: usize = 256;
const MAX_SESSION_SUBSCRIPTIONS: usize = 256;
const MAX_SPARK_REVIEWS: usize = 64;
const MAX_SPARK_AI_CANCELLED: usize = 512;
#[path = "spark_agent.rs"]
mod spark_agent;
const MAX_SPARK_AGENT_RUNS: usize = 256;
const MAX_PEER_PENDING_INVOKES: usize = 256;
const PEER_PENDING_INVOKE_TTL_SECS: u64 = 120;

const VOICE_STOP_WORDS: &[&str] = &[
    "src",
    "dist",
    "build",
    "target",
    "node_modules",
    "tests",
    "test",
    "docs",
    "scripts",
    "assets",
    "public",
    "static",
    "components",
    "utils",
    "types",
    "index",
    "main",
    "mod",
    "lib",
    "readme",
    "license",
    "package",
    "cargo",
    "tsconfig",
    "vite",
    "config",
    "common",
    "shared",
    "styles",
    "images",
    "icons",
    "fonts",
    "locales",
    "default",
    "internal",
];

// ============================================================================
// Shared Helpers
// ============================================================================

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn now_rfc3339() -> String {
    Utc::now().to_rfc3339()
}

fn to_json_value(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|err| format!("Failed to serialize response: {err}"))
}

fn parse_request<T: for<'de> Deserialize<'de>>(params: &Value) -> Result<T, String> {
    let req = unwrap_request(params);
    serde_json::from_value(req.clone()).map_err(|err| format!("Invalid request parameters: {err}"))
}

fn extract_str<'a>(req: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(val) = req.get(*key).and_then(Value::as_str) {
            return Some(val);
        }
    }
    None
}

fn require_str(req: &Value, keys: &[&str], label: &str) -> Result<String, String> {
    extract_str(req, keys)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| format!("Missing '{label}' parameter"))
}

/// Parses the optional fingerprint browser engine selector (`"camoufox"` /
/// `"chromium"`, camelCase or snake_case key). Absent or empty values keep
/// the configured engine (`None`).
fn parse_fingerprint_browser_engine(req: &Value) -> Result<Option<BrowserEngineKind>, String> {
    let Some(raw) = extract_str(req, &["engine"]) else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    match trimmed.to_ascii_lowercase().as_str() {
        "camoufox" => Ok(Some(BrowserEngineKind::Camoufox)),
        "chromium" => Ok(Some(BrowserEngineKind::Chromium)),
        other => Err(format!(
            "Unsupported fingerprint browser engine '{other}'; expected 'camoufox' or 'chromium'"
        )),
    }
}

fn build_fingerprint_launch_next_step(
    instance: &openbitfun_core::service::fingerprint_browser::RunningBrowserInstance,
    slipwing_connected: bool,
    wisp_helper_path: Option<&str>,
    wisp_helper_url: Option<&str>,
) -> String {
    if instance.mode == LaunchMode::Login {
        return format!(
            "Headed login window is open for profile '{}' (no debugging port). Once sign-in finishes, call fingerprint_browser_launch(profileId: '{}', mode: 'automation') to automate it.",
            instance.profile_id, instance.profile_id
        );
    }

    match instance.effective_engine() {
        BrowserEngineKind::Camoufox => {
            let helper_note = match (wisp_helper_path, wisp_helper_url) {
                (Some(path), Some(file_url)) => format!(
                    " For long batch Node scripts via job_start, use the bundled Wisp helper (`withPage(...)`) instead of hand-writing WebDriver BiDi WebSocket code: in `.cjs` use `require({path:?})`, or in ESM `.mjs` use `import {{ withPage }} from {file_url:?}` (file:// URL avoids Windows ESM scheme errors)."
                ),
                (Some(path), None) => format!(
                    " For long batch Node scripts via job_start, use the bundled Wisp helper (`withPage(...)`) via `require({path:?})` (in `.cjs`) or `pathToFileURL({path:?}).href` (in `.mjs`) instead of hand-writing WebDriver BiDi WebSocket code."
                ),
                _ => " For long batch scripts, never hand-write raw WebDriver BiDi WebSocket code."
                    .to_string(),
            };
            if slipwing_connected {
                format!(
                    "Slipwing is already connected to this Camoufox profile. Call workflow_run directly using web.open / web.read / web.eval / web.click / web.fetchWithCookies (no workflow_connect needed).{helper_note} Never spawn camoucat.exe manually."
                )
            } else {
                let endpoint = instance
                    .bidi_url
                    .as_deref()
                    .unwrap_or("ws://127.0.0.1:<port>/session");
                format!(
                    "Call workflow_connect(cdp: \"{endpoint}\"), then call workflow_run using web.open / web.read / web.eval / web.click.{helper_note} Never spawn camoucat.exe manually."
                )
            }
        }
        BrowserEngineKind::Chromium => {
            if slipwing_connected {
                "Slipwing is already connected to this Chromium profile. Call workflow_run directly using web.open / web.read / web.eval / web.click (no workflow_connect needed).".to_string()
            } else {
                let endpoint = instance
                    .ws_endpoint
                    .as_deref()
                    .or(instance.cdp_url.as_deref())
                    .unwrap_or("http://127.0.0.1:<port>");
                format!(
                    "Call workflow_connect(cdp: \"{endpoint}\"), then call workflow_run using web.open / web.read / web.eval / web.click."
                )
            }
        }
    }
}

fn sanitize_path_component(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.') {
                ch
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        "item".to_string()
    } else {
        cleaned
    }
}

const MAX_SLIDE_HTML_BYTES: usize = 512 * 1024;

fn validate_spark_id(id: &str) -> bool {
    let trimmed = id.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 128
        && !trimmed.starts_with('.')
        && !trimmed.ends_with('.')
        && !trimmed.contains("..")
        && trimmed != "."
        && trimmed != ".."
        && trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
}

fn validate_pip_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Spark PiP url must not be empty".to_string());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("Spark PiP url must not contain control characters or whitespace".to_string());
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| "Spark PiP url is not a valid URL".to_string())?;
    if !matches!(parsed.scheme(), "spark" | "http" | "https") {
        return Err(format!(
            "Spark PiP url scheme '{}' is not allowed",
            parsed.scheme()
        ));
    }
    if parsed.host_str().is_none() {
        return Err("Spark PiP url must include a host".to_string());
    }
    Ok(trimmed.to_string())
}

fn decode_xml_html_entities_once(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some(rel_semi) = bytes[i + 1..].iter().take(16).position(|&b| b == b';') {
                let end_idx = i + 1 + rel_semi;
                let decoded: Option<char> = if let Some(entity) = input.get(i + 1..end_idx) {
                    if let Some(num) = entity.strip_prefix('#') {
                        let parsed = if let Some(hex) =
                            num.strip_prefix('x').or_else(|| num.strip_prefix('X'))
                        {
                            u32::from_str_radix(hex, 16).ok()
                        } else {
                            num.parse::<u32>().ok()
                        };
                        parsed.and_then(char::from_u32)
                    } else {
                        match entity.to_ascii_lowercase().as_str() {
                            "colon" => Some(':'),
                            "tab" => Some('\t'),
                            "newline" => Some('\n'),
                            "amp" => Some('&'),
                            "lt" => Some('<'),
                            "gt" => Some('>'),
                            "quot" => Some('"'),
                            "apos" => Some('\''),
                            _ => None,
                        }
                    }
                } else {
                    None
                };
                if let Some(ch) = decoded {
                    out.push(ch);
                    i = end_idx + 1;
                    continue;
                }
            } else if i + 2 < bytes.len() && bytes[i + 1] == b'#' {
                // Also decode semicolon-less numeric entities (e.g. `&#x6a`, `&#106`)
                let start = i + 2;
                let (is_hex, digit_start) =
                    if matches!(bytes[start], b'x' | b'X') && start + 1 < bytes.len() {
                        (true, start + 1)
                    } else {
                        (false, start)
                    };
                let mut end = digit_start;
                while end < bytes.len() && end - digit_start < 7 {
                    let valid = if is_hex {
                        bytes[end].is_ascii_hexdigit()
                    } else {
                        bytes[end].is_ascii_digit()
                    };
                    if !valid {
                        break;
                    }
                    end += 1;
                }
                if end > digit_start {
                    let slice = &input[digit_start..end];
                    let parsed = if is_hex {
                        u32::from_str_radix(slice, 16).ok()
                    } else {
                        slice.parse::<u32>().ok()
                    };
                    if let Some(ch) = parsed.and_then(char::from_u32) {
                        out.push(ch);
                        i = end;
                        continue;
                    }
                }
            }
        }
        // Safe UTF-8 character advance
        if let Some(ch) = input[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn decode_xml_html_entities(input: &str) -> String {
    let mut current = input.to_string();
    for _ in 0..3 {
        let next = decode_xml_html_entities_once(&current);
        if next == current {
            break;
        }
        current = next;
    }
    current
}

fn contains_inline_event_handler(lower_html: &str) -> bool {
    let bytes = lower_html.as_bytes();
    let mut i = 0;
    while i + 3 < bytes.len() {
        if (i == 0
            || bytes[i - 1].is_ascii_whitespace()
            || bytes[i - 1].is_ascii_control()
            || matches!(bytes[i - 1], b'<' | b'/' | b'"' | b'\'' | b':'))
            && bytes[i] == b'o'
            && bytes[i + 1] == b'n'
            && bytes[i + 2].is_ascii_alphabetic()
        {
            let mut j = i + 2;
            while j < bytes.len() && bytes[j].is_ascii_alphabetic() {
                j += 1;
            }
            while j < bytes.len()
                && (bytes[j].is_ascii_whitespace() || bytes[j].is_ascii_control())
            {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'=' {
                return true;
            }
        }
        i += 1;
    }
    false
}

/// Inspects all `<tag ...>` and `</tag>` tokens (including XML namespace prefixes like `<svg:script>`).
fn inspect_slide_svg_tags(lower_html: &str) -> Result<(), String> {
    const FORBIDDEN_OPEN_OR_CLOSE_TAGS: &[&str] = &[
        "script",
        "iframe",
        "object",
        "embed",
        "applet",
        "base",
        "meta",
        "link",
        "svg",
        "foreignobject",
        "style",
        "animate",
        "animatemotion",
        "animatetransform",
        "set",
        "use",
        "handler",
        "listener",
        "feimage",
    ];

    let bytes = lower_html.as_bytes();
    let mut i = 0;
    let mut div_depth: i32 = 0;
    while i < bytes.len() {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        let mut j = i + 1;
        while j < bytes.len() && (bytes[j].is_ascii_whitespace() || bytes[j].is_ascii_control()) {
            j += 1;
        }
        if j >= bytes.len() {
            break;
        }
        // XML declaration / processing instruction / DOCTYPE / ENTITY / CDATA
        if bytes[j] == b'!' || bytes[j] == b'?' {
            let tail = &lower_html[j..];
            if tail.starts_with("!--") {
                // Skip HTML/XML comment safely
                if let Some(end_rel) = tail.find("-->") {
                    i = j + end_rel + 3;
                    continue;
                }
                return Err("Slide SVG HTML contains unterminated comment".to_string());
            }
            return Err(
                "Slide SVG HTML must not contain XML declarations, processing instructions, or CDATA"
                    .to_string(),
            );
        }

        let is_closing = bytes[j] == b'/';
        if is_closing {
            j += 1;
            while j < bytes.len()
                && (bytes[j].is_ascii_whitespace() || bytes[j].is_ascii_control())
            {
                j += 1;
            }
        }

        let name_start = j;
        while j < bytes.len()
            && (bytes[j].is_ascii_alphanumeric() || matches!(bytes[j], b':' | b'-' | b'_' | b'.'))
        {
            j += 1;
        }
        if j == name_start {
            i += 1;
            continue;
        }
        let raw_name = &lower_html[name_start..j];
        // Strip any XML namespace prefix (`svg:script` -> `script`, `xhtml:div` -> `div`).
        let local_name = raw_name.rsplit(':').next().unwrap_or(raw_name);

        if FORBIDDEN_OPEN_OR_CLOSE_TAGS.contains(&local_name) {
            return Err(format!(
                "Slide SVG HTML must not contain active, SVG, or breakout tag '<{}{}>'",
                if is_closing { "/" } else { "" },
                raw_name
            ));
        }
        // Reject any XML namespace-prefixed element outright (e.g. `<x:a>`, `<svg:g>`)
        if raw_name.contains(':') {
            return Err(format!(
                "Slide SVG HTML must not contain XML namespace-prefixed tag '<{raw_name}>'"
            ));
        }

        // Track `<div>` nesting so an unbalanced `</div>` cannot prematurely close the outer wrapper
        // `<div xmlns="http://www.w3.org/1999/xhtml">{html}</div>` and break into `<foreignObject>`/`<svg>`.
        // Also scan forward to the closing `>` to detect self-closing `<div/>` and `xmlns` attributes.
        let mut k = j;
        let mut in_quote: Option<u8> = None;
        while k < bytes.len() {
            let b = bytes[k];
            if let Some(q) = in_quote {
                if b == q {
                    in_quote = None;
                }
            } else if b == b'"' || b == b'\'' {
                in_quote = Some(b);
            } else if b == b'>' {
                break;
            }
            k += 1;
        }
        if k >= bytes.len() {
            return Err("Slide SVG HTML contains an unclosed tag".to_string());
        }
        let tag_attr_slice = &lower_html[j..k];
        let is_self_closing = tag_attr_slice.trim_end().ends_with('/');

        if !is_closing && tag_attr_slice.contains("xmlns") {
            return Err(
                "Slide SVG HTML must not redeclare XML namespaces (xmlns)".to_string(),
            );
        }

        if local_name == "div" {
            if is_closing {
                div_depth -= 1;
                if div_depth < 0 {
                    return Err(
                        "Slide SVG HTML contains unbalanced </div> wrapper breakout".to_string(),
                    );
                }
            } else if !is_self_closing {
                div_depth += 1;
            }
        }

        i = k + 1;
    }
    if div_depth != 0 {
        return Err("Slide SVG HTML contains unbalanced <div> tags".to_string());
    }
    Ok(())
}

fn contains_dangerous_uri_scheme(decoded_lower: &str) -> bool {
    // Strip ASCII whitespace and control chars before matching URI schemes so
    // `java\tscript:`, `java&#x0a;script:`, and `data: text/html` are all caught.
    let compact: String = decoded_lower
        .chars()
        .filter(|c| !c.is_ascii_whitespace() && !c.is_ascii_control())
        .collect();
    compact.contains("javascript:")
        || compact.contains("vbscript:")
        || compact.contains("data:text/html")
        || compact.contains("data:image/svg")
        || compact.contains("data:application/xhtml")
}

fn validate_slide_svg_html(html: &str) -> Result<(), String> {
    if html.len() > MAX_SLIDE_HTML_BYTES {
        return Err(format!(
            "Slide HTML exceeds maximum allowed size of {} bytes",
            MAX_SLIDE_HTML_BYTES
        ));
    }
    if html.contains('\0') {
        return Err("Slide SVG HTML must not contain NUL bytes".to_string());
    }
    let lower = html.to_ascii_lowercase();
    inspect_slide_svg_tags(&lower)?;

    let decoded_lower = decode_xml_html_entities(&lower).to_ascii_lowercase();
    if contains_dangerous_uri_scheme(&lower) || contains_dangerous_uri_scheme(&decoded_lower) {
        return Err("Slide SVG HTML must not contain scriptable URI schemes".to_string());
    }
    if contains_inline_event_handler(&lower) || contains_inline_event_handler(&decoded_lower) {
        return Err("Slide SVG HTML must not contain inline event handlers".to_string());
    }
    Ok(())
}

fn slugify_spark_id(name: &str) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in name.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
        if slug.len() >= 32 {
            break;
        }
    }
    let trimmed = slug.trim_matches('-');
    let short_uuid = Uuid::new_v4().simple().to_string();
    let suffix = &short_uuid[..8];
    if trimmed.is_empty() {
        format!("spark-{suffix}")
    } else {
        format!("{trimmed}-{suffix}")
    }
}

fn user_home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn host_machine_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Flint Desktop".to_string())
}

fn default_true() -> bool {
    true
}

fn shell_quote_posix(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = if chunk.len() > 1 {
            u32::from(chunk[1])
        } else {
            0
        };
        let b2 = if chunk.len() > 2 {
            u32::from(chunk[2])
        } else {
            0
        };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[path = "ssh_forward.rs"]
mod ssh_forward;
use ssh_forward::LiveForward;

fn detect_lan_ip() -> String {
    if let Ok(socket) = UdpSocket::bind("0.0.0.0:0") {
        if socket.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = socket.local_addr() {
                let ip = addr.ip();
                if !ip.is_loopback() && !ip.is_unspecified() {
                    return ip.to_string();
                }
            }
        }
    }
    "127.0.0.1".to_string()
}

fn load_json_or_default<T: for<'de> Deserialize<'de> + Default>(path: &Path) -> T {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<T>(&raw).ok())
        .unwrap_or_default()
}

fn save_json_struct<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let val = serde_json::to_value(value)
        .map_err(|err| format!("Failed to serialize {}: {err}", path.display()))?;
    atomic_write_json(path, &val)
}

fn task_resource(root: &str, relative: &str) -> Result<fs::File, String> {
    flint_host_paths::confined::Directory::open(Path::new(root))
        .and_then(|dir| dir.entry(Path::new(relative))?.read())
        .map_err(|e| format!("Task resource unavailable: {e}"))
}

// ============================================================================
// Section 1 DTOs: SSH & Remote FS
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshConnectionOptions {
    connect_timeout_secs: u64,
    auth_timeout_secs: u64,
    auth_attempts: u32,
    connect_attempts: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContainerWorkspaceConfig {
    name: String,
    access: String,
    local: bool,
    docker_path: String,
    shell: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    user: Option<String>,
    interactive: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WslWorkspaceConfig {
    distribution: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    user: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
enum SshAuthMethod {
    Password {
        #[serde(default)]
        password: String,
    },
    PrivateKey {
        #[serde(rename = "keyPath")]
        key_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        passphrase: Option<String>,
        #[serde(
            rename = "certificatePath",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        certificate_path: Option<String>,
    },
    Agent {
        #[serde(
            rename = "keyFingerprint",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        key_fingerprint: Option<String>,
        #[serde(
            rename = "fallbackKeyPath",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        fallback_key_path: Option<String>,
    },
    KeyboardInteractive {
        #[serde(default)]
        responses: Vec<String>,
    },
    None,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
enum SavedAuthType {
    Password,
    PrivateKey {
        #[serde(rename = "keyPath")]
        key_path: String,
        #[serde(
            rename = "certificatePath",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        certificate_path: Option<String>,
    },
    Agent {
        #[serde(
            rename = "keyFingerprint",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        key_fingerprint: Option<String>,
        #[serde(
            rename = "fallbackKeyPath",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        fallback_key_path: Option<String>,
    },
    KeyboardInteractive,
    None,
}

impl From<&SshAuthMethod> for SavedAuthType {
    fn from(auth: &SshAuthMethod) -> Self {
        match auth {
            SshAuthMethod::Password { .. } => Self::Password,
            SshAuthMethod::PrivateKey {
                key_path,
                certificate_path,
                ..
            } => Self::PrivateKey {
                key_path: key_path.clone(),
                certificate_path: certificate_path.clone(),
            },
            SshAuthMethod::Agent {
                key_fingerprint,
                fallback_key_path,
            } => Self::Agent {
                key_fingerprint: key_fingerprint.clone(),
                fallback_key_path: fallback_key_path.clone(),
            },
            SshAuthMethod::KeyboardInteractive { .. } => Self::KeyboardInteractive,
            SshAuthMethod::None => Self::None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshConnectionConfig {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    host: String,
    #[serde(default = "default_ssh_port")]
    port: u16,
    #[serde(default)]
    username: String,
    #[serde(default = "default_ssh_auth")]
    auth: SshAuthMethod,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    default_workspace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    proxy_jump: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    proxy_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    container: Option<ContainerWorkspaceConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    wsl: Option<WslWorkspaceConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    options: Option<SshConnectionOptions>,
}

fn default_ssh_port() -> u16 {
    22
}

fn default_ssh_auth() -> SshAuthMethod {
    SshAuthMethod::None
}

impl SshConnectionConfig {
    fn uses_local_process(&self) -> bool {
        self.wsl.is_some()
            || self
                .container
                .as_ref()
                .is_some_and(|c| c.local && c.access != "sshd")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedConnection {
    id: String,
    name: String,
    host: String,
    port: u16,
    username: String,
    auth_type: SavedAuthType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    default_workspace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_connected: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    proxy_jump: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    proxy_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    container: Option<ContainerWorkspaceConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    wsl: Option<WslWorkspaceConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    options: Option<SshConnectionOptions>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PersistedSshConnections {
    connections: Vec<SavedConnection>,
    stored_password_ids: HashSet<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServerInfo {
    os_type: String,
    hostname: String,
    home_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshConnectionResult {
    success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    connection_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    server_info: Option<ServerInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionTestStage {
    id: String,
    label: String,
    success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionTestReport {
    success: bool,
    stages: Vec<ConnectionTestStage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    server_info: Option<ServerInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resolved_container_access: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DockerContainerInfo {
    id: String,
    name: String,
    image: String,
    status: String,
    state: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WslDistributions {
    supported: bool,
    distributions: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshConfigEntry {
    host: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    hostname: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    user: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    identity_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    certificate_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    agent: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    proxy_jump: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshConfigLookupResult {
    found: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    config: Option<SshConfigEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteFileEntry {
    name: String,
    path: String,
    is_dir: bool,
    is_file: bool,
    is_symlink: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    modified: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteTreeNode {
    name: String,
    path: String,
    is_dir: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    children: Option<Vec<RemoteTreeNode>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteWorkspace {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    workspace_id: Option<String>,
    connection_id: String,
    connection_name: String,
    remote_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ssh_host: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PersistedRemoteWorkspaces {
    active: Option<RemoteWorkspace>,
    entries: Vec<RemoteWorkspace>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PortForwardRequest {
    connection_id: String,
    remote_port: u16,
    #[serde(default)]
    remote_host: Option<String>,
    #[serde(default)]
    local_port: Option<u16>,
    #[serde(default)]
    expose_on_lan: bool,
    #[serde(default)]
    label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PortForward {
    id: String,
    connection_id: String,
    direction: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    local_host: String,
    local_port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    requested_local_port: Option<u16>,
    remote_host: String,
    remote_port: u16,
    active_connections: u32,
    total_connections: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteListeningPort {
    port: u16,
    bind_address: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    process: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pid: Option<u32>,
}

#[derive(Debug, Clone)]
enum ActiveSshTransport {
    /// Local loopback / local-filesystem-backed session (for local workspaces or tests).
    Local,
    /// OpenSSH CLI transport using `ssh`.
    OpenSsh {
        host: String,
        port: u16,
        username: String,
        identity_file: Option<String>,
        proxy_jump: Option<String>,
    },
    /// Local Docker container via `docker exec`.
    LocalDocker {
        docker_path: String,
        container_name: String,
        user: Option<String>,
    },
    /// Local WSL distribution via `wsl.exe`.
    Wsl {
        distribution: String,
        user: Option<String>,
    },
}

#[derive(Debug, Clone)]
struct ActiveSshConnection {
    config: SshConnectionConfig,
    server_info: ServerInfo,
    transport: ActiveSshTransport,
}

// ============================================================================
// ~/.ssh/config Parser
// ============================================================================

fn ssh_pattern_matches(pattern: &str, host: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let s: Vec<char> = host.chars().collect();
    let mut dp = vec![vec![false; s.len() + 1]; p.len() + 1];
    dp[0][0] = true;
    for i in 1..=p.len() {
        if p[i - 1] == '*' {
            dp[i][0] = dp[i - 1][0];
        }
    }
    for i in 1..=p.len() {
        for j in 1..=s.len() {
            dp[i][j] = match p[i - 1] {
                '*' => dp[i - 1][j] || dp[i][j - 1],
                '?' => dp[i - 1][j - 1],
                ch => ch.eq_ignore_ascii_case(&s[j - 1]) && dp[i - 1][j - 1],
            };
        }
    }
    dp[p.len()][s.len()]
}

fn expand_tilde_path(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"');
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        if let Some(home) = user_home_dir() {
            return home.join(rest).to_string_lossy().into_owned();
        }
    }
    trimmed.to_string()
}

#[derive(Debug, Clone)]
struct SshConfigBlock {
    patterns: Vec<String>,
    hostname: Option<String>,
    port: Option<u16>,
    user: Option<String>,
    identity_file: Option<String>,
    certificate_file: Option<String>,
    agent: Option<bool>,
    proxy_jump: Option<String>,
}

fn parse_ssh_config_content(content: &str) -> Vec<SshConfigBlock> {
    let mut blocks: Vec<SshConfigBlock> = Vec::new();
    let mut current: Option<SshConfigBlock> = None;

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        // Strip inline comments not inside quotes.
        let line = match line.find(" #") {
            Some(idx) => line[..idx].trim(),
            None => line,
        };
        let (key, value) = if let Some((k, v)) = line.split_once('=') {
            (k.trim(), v.trim())
        } else {
            let mut parts = line.splitn(2, char::is_whitespace);
            let k = parts.next().unwrap_or("").trim();
            let v = parts.next().unwrap_or("").trim();
            (k, v)
        };
        if key.is_empty() || value.is_empty() {
            continue;
        }

        match key.to_ascii_lowercase().as_str() {
            "host" => {
                if let Some(block) = current.take() {
                    blocks.push(block);
                }
                let patterns: Vec<String> = value
                    .split_whitespace()
                    .map(|p| p.trim_matches('"').to_string())
                    .filter(|p| !p.is_empty())
                    .collect();
                current = Some(SshConfigBlock {
                    patterns,
                    hostname: None,
                    port: None,
                    user: None,
                    identity_file: None,
                    certificate_file: None,
                    agent: None,
                    proxy_jump: None,
                });
            }
            "match" => {
                // End current Host block on Match directives.
                if let Some(block) = current.take() {
                    blocks.push(block);
                }
            }
            "hostname" => {
                if let Some(block) = current.as_mut() {
                    if block.hostname.is_none() {
                        block.hostname = Some(value.trim_matches('"').to_string());
                    }
                }
            }
            "port" => {
                if let Some(block) = current.as_mut() {
                    if block.port.is_none() {
                        block.port = value.trim_matches('"').parse::<u16>().ok();
                    }
                }
            }
            "user" => {
                if let Some(block) = current.as_mut() {
                    if block.user.is_none() {
                        block.user = Some(value.trim_matches('"').to_string());
                    }
                }
            }
            "identityfile" => {
                if let Some(block) = current.as_mut() {
                    if block.identity_file.is_none() {
                        block.identity_file = Some(expand_tilde_path(value));
                    }
                }
            }
            "certificatefile" => {
                if let Some(block) = current.as_mut() {
                    if block.certificate_file.is_none() {
                        block.certificate_file = Some(expand_tilde_path(value));
                    }
                }
            }
            "forwardagent" | "addkeystoagent" => {
                if let Some(block) = current.as_mut() {
                    if block.agent.is_none() {
                        let lower = value.trim_matches('"').to_ascii_lowercase();
                        block.agent = Some(matches!(lower.as_str(), "yes" | "true" | "1"));
                    }
                }
            }
            "proxyjump" => {
                if let Some(block) = current.as_mut() {
                    if block.proxy_jump.is_none() {
                        block.proxy_jump = Some(value.trim_matches('"').to_string());
                    }
                }
            }
            _ => {}
        }
    }

    if let Some(block) = current {
        blocks.push(block);
    }
    blocks
}

fn default_ssh_config_path() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("FLINT_SSH_CONFIG_PATH") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    user_home_dir().map(|home| home.join(".ssh").join("config"))
}

fn list_ssh_config_hosts_from_str(content: &str) -> Vec<SshConfigEntry> {
    let blocks = parse_ssh_config_content(content);
    let mut seen = HashSet::new();
    let mut entries = Vec::new();
    for block in &blocks {
        for pattern in &block.patterns {
            if pattern.starts_with('!') || pattern.contains('*') || pattern.contains('?') {
                continue;
            }
            if !seen.insert(pattern.clone()) {
                continue;
            }
            let resolved = resolve_ssh_config_from_blocks(&blocks, pattern);
            if let Some(entry) = resolved {
                entries.push(entry);
            }
        }
    }
    entries
}

fn resolve_ssh_config_from_blocks(blocks: &[SshConfigBlock], host: &str) -> Option<SshConfigEntry> {
    let mut matched_any = false;
    let mut entry = SshConfigEntry {
        host: host.to_string(),
        hostname: None,
        port: None,
        user: None,
        identity_file: None,
        certificate_file: None,
        agent: None,
        proxy_jump: None,
    };

    for block in blocks {
        let mut positive = false;
        let mut negated = false;
        for pattern in &block.patterns {
            if let Some(neg) = pattern.strip_prefix('!') {
                if ssh_pattern_matches(neg, host) {
                    negated = true;
                }
            } else if ssh_pattern_matches(pattern, host) {
                positive = true;
            }
        }
        if positive && !negated {
            matched_any = true;
            if entry.hostname.is_none() {
                entry.hostname = block.hostname.clone();
            }
            if entry.port.is_none() {
                entry.port = block.port;
            }
            if entry.user.is_none() {
                entry.user = block.user.clone();
            }
            if entry.identity_file.is_none() {
                entry.identity_file = block.identity_file.clone();
            }
            if entry.certificate_file.is_none() {
                entry.certificate_file = block.certificate_file.clone();
            }
            if entry.agent.is_none() {
                entry.agent = block.agent;
            }
            if entry.proxy_jump.is_none() {
                entry.proxy_jump = block.proxy_jump.clone();
            }
        }
    }

    if matched_any {
        Some(entry)
    } else {
        None
    }
}

fn read_ssh_config_content(override_path: Option<&Path>) -> Option<String> {
    let path = override_path
        .map(Path::to_path_buf)
        .or_else(default_ssh_config_path)?;
    fs::read_to_string(path).ok()
}

// ============================================================================
// Section 2 DTOs: Remote Connect & Account Devices (snake_case wire format)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DeviceInfo {
    device_id: String,
    device_name: String,
    mac_address: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_alias: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_os: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_os_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_client_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_client_protocol: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client_protocol: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    compatible: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ConnectionMethodInfo {
    id: String,
    name: String,
    available: bool,
    description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RemoteClientInfo {
    id: String,
    name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RemoteRouteStatus {
    method: String,
    relay_connected: bool,
    relay_url: Option<String>,
    clients: Vec<RemoteClientInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RemoteConnectStatus {
    remote_control_allowed: bool,
    connections: Vec<RemoteRouteStatus>,
    relay_connected: bool,
    relay_url: Option<String>,
    active_method: Option<RemoteConnectionMethod>,
    clients: Vec<RemoteClientInfo>,
    bot_connected: Option<String>,
    bot_verbose_mode: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct LanNetworkInterface {
    interface_name: String,
    ip: String,
    gateway_ip: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct LanNetworkInfo {
    local_ip: String,
    gateway_ip: Option<String>,
    available_ips: Vec<LanNetworkInterface>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AccountDeviceInfo {
    device_id: String,
    device_name: String,
    online: bool,
    last_seen_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_alias: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_os: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_os_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_client_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_client_protocol: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client_protocol: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    compatible: Option<bool>,
}

// Older daemons also wrote routing and policy bits here. They are not
// evidence of a live socket or device consent. Preserve the file untouched.
#[derive(Default, Deserialize)]
struct RemoteConnectPreferences {
    #[serde(default)]
    bot_verbose_mode: bool,
}

#[derive(Debug, Clone)]
struct SessionSubscriptionRecord {
    target_device_id: String,
    session_id: String,
}

// ============================================================================
// Section 3 DTOs: Dispatch
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum DispatchTargetRequest {
    Local,
    Ssh {
        #[serde(rename = "connectionId")]
        connection_id: String,
        #[serde(rename = "workspacePath")]
        workspace_path: String,
    },
    Device {
        #[serde(rename = "deviceId")]
        device_id: String,
        #[serde(rename = "workspacePath")]
        workspace_path: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum DispatchTarget {
    Local,
    Ssh {
        #[serde(rename = "connectionId")]
        connection_id: String,
        #[serde(rename = "workspacePath")]
        workspace_path: String,
        #[serde(rename = "displayName")]
        display_name: String,
    },
    Device {
        #[serde(rename = "deviceId")]
        device_id: String,
        #[serde(rename = "workspacePath")]
        workspace_path: String,
        #[serde(rename = "displayName")]
        display_name: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutboundDispatchRecord {
    job_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    submit_fingerprint: Option<String>,
    target: DispatchTarget,
    session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_workspace_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    baseline_worktree_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    baseline_worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    baseline_project_workspace_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    remote_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    synced_head_commit: Option<String>,
    workspace_path: String,
    prompt_preview: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    agent_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    approval_policy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reasoning_preset: Option<String>,
    last_cursor: usize,
    last_state: String,
    created_at: String,
    updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DispatchSubmitRequest {
    target: DispatchTargetRequest,
    #[serde(default)]
    base_ref: Option<String>,
    #[serde(default)]
    include_uncommitted: bool,
    job_id: String,
    session_id: String,
    agent_type: String,
    prompt: String,
    approval_policy: String,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    reasoning_preset: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    source_workspace_path: Option<String>,
    #[serde(default)]
    source_workspace_id: Option<String>,
    #[serde(default)]
    attachments: Vec<Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct DispatchJobEventLog {
    events: Vec<Value>,
    pending_permissions: Vec<Value>,
    last_error: Option<String>,
}

// ============================================================================
// Section 4 DTOs: Voice Vocabulary & Correction (runtime DTOs live in voice_input_runtime.rs)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoiceVocabularyEntry {
    term: String,
    #[serde(default)]
    aliases: Vec<String>,
    #[serde(default = "default_vocab_source")]
    source: String,
    #[serde(default)]
    added_at: String,
}

fn default_vocab_source() -> String {
    "manual".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoiceVocabularySnapshot {
    terms: Vec<VoiceVocabularyEntry>,
    max_terms: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoiceVocabAddResponse {
    vocabulary: VoiceVocabularySnapshot,
    added: usize,
    merged: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedVoiceVocab {
    version: u32,
    terms: Vec<VoiceVocabularyEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoiceCorrectionChange {
    from: String,
    to: String,
    in_vocabulary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoiceCorrectResponse {
    text: String,
    changes: Vec<VoiceCorrectionChange>,
    model_name: String,
    elapsed_ms: u64,
}

fn normalize_vocab_term(raw: &str) -> Option<String> {
    if raw.contains('\n') || raw.contains('\r') {
        return None;
    }
    let cleaned = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let len = cleaned.chars().count();
    if (1..=VOICE_MAX_TERM_LEN).contains(&len) {
        Some(cleaned)
    } else {
        None
    }
}

fn normalize_vocab_aliases(raw: &[String], term_key: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    seen.insert(term_key.to_string());
    let mut out = Vec::new();
    for item in raw {
        if let Some(clean) = normalize_vocab_term(item) {
            let key = clean.to_ascii_lowercase();
            if seen.insert(key) {
                out.push(clean);
                if out.len() >= VOICE_MAX_ALIASES {
                    break;
                }
            }
        }
    }
    out
}

fn is_camel_case_ident(s: &str) -> bool {
    s.chars().any(|c| c.is_ascii_uppercase()) && s.chars().any(|c| c.is_ascii_lowercase())
}

fn scan_workspace_vocab_terms(workspace_path: &Path, limit: usize) -> Vec<String> {
    if !workspace_path.is_dir() {
        return Vec::new();
    }
    let stop: HashSet<&str> = VOICE_STOP_WORDS.iter().copied().collect();
    let mut counts: HashMap<String, (String, usize)> = HashMap::new();

    let mut bump = |candidate: &str, weight: usize| {
        let trimmed = candidate.trim();
        if trimmed.len() < 3 || trimmed.len() > 40 {
            return;
        }
        if !trimmed.chars().any(|c| c.is_ascii_alphabetic()) {
            return;
        }
        if !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return;
        }
        let lower = trimmed.to_ascii_lowercase();
        if stop.contains(lower.as_str()) {
            return;
        }
        counts
            .entry(lower)
            .and_modify(|(_, c)| *c += weight)
            .or_insert_with(|| (trimmed.to_string(), weight));
    };

    if let Some(root_name) = workspace_path.file_name().and_then(|n| n.to_str()) {
        bump(root_name, 5);
    }

    if let Ok(pkg_raw) = fs::read_to_string(workspace_path.join("package.json")) {
        if let Ok(val) = serde_json::from_str::<Value>(&pkg_raw) {
            if let Some(name) = val.get("name").and_then(Value::as_str) {
                let bare = name
                    .trim_start_matches('@')
                    .split('/')
                    .next_back()
                    .unwrap_or(name);
                bump(bare, 6);
            }
        }
    }

    if let Ok(cargo_raw) = fs::read_to_string(workspace_path.join("Cargo.toml")) {
        for line in cargo_raw.lines().take(80) {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("name = ") {
                let name = rest.trim().trim_matches('"');
                bump(name, 6);
            }
        }
    }

    let mut stack = vec![(workspace_path.to_path_buf(), 0usize)];
    let mut visited = 0usize;
    while let Some((dir, depth)) = stack.pop() {
        if depth > 4 || visited >= 600 {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            visited += 1;
            if visited >= 600 {
                break;
            }
            let path = entry.path();
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if name.starts_with('.') {
                continue;
            }
            let lower = name.to_ascii_lowercase();
            if path.is_dir() {
                if matches!(
                    lower.as_str(),
                    "node_modules"
                        | "target"
                        | "dist"
                        | "build"
                        | ".git"
                        | "vendor"
                        | "__pycache__"
                ) {
                    continue;
                }
                if name.contains('-') || name.contains('_') || is_camel_case_ident(&name) {
                    bump(&name, 2);
                }
                stack.push((path, depth + 1));
            } else if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                if is_camel_case_ident(stem) && stem.len() >= 5 {
                    bump(stem, 1);
                }
            }
        }
    }

    let mut ranked: Vec<(String, usize)> = counts.into_values().collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    ranked
        .into_iter()
        .take(limit)
        .map(|(term, _)| term)
        .collect()
}

fn replace_case_insensitive(haystack: &str, needle: &str, replacement: &str) -> (String, bool) {
    if needle.is_empty() {
        return (haystack.to_string(), false);
    }
    let hay_lower = haystack.to_ascii_lowercase();
    let needle_lower = needle.to_ascii_lowercase();
    if !hay_lower.contains(&needle_lower) {
        return (haystack.to_string(), false);
    }
    let mut result = String::with_capacity(haystack.len());
    let mut cursor = 0usize;
    let mut changed = false;
    while let Some(pos) = hay_lower[cursor..].find(&needle_lower) {
        let abs = cursor + pos;
        let end = abs + needle.len();
        if end <= haystack.len() && haystack.is_char_boundary(abs) && haystack.is_char_boundary(end)
        {
            result.push_str(&haystack[cursor..abs]);
            result.push_str(replacement);
            cursor = end;
            changed = true;
        } else {
            break;
        }
    }
    result.push_str(&haystack[cursor..]);
    (result, changed)
}

// ============================================================================
// Section 5 DTOs: Sparks 2.0 Runtime, DB, Snapshots, Bundles, Bus, Agent, PiP
// ============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct SparkSource {
    #[serde(default)]
    html: String,
    #[serde(default)]
    css: String,
    #[serde(default, alias = "uiJs")]
    ui_js: String,
    #[serde(default, alias = "esmDependencies")]
    esm_dependencies: Vec<Value>,
    #[serde(default, alias = "workerJs")]
    worker_js: String,
    #[serde(default, alias = "npmDependencies")]
    npm_dependencies: Vec<Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct SparkRuntimeState {
    source_revision: String,
    content_hash: String,
    deps_revision: String,
    deps_dirty: bool,
    worker_restart_required: bool,
    ui_recompile_required: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SparkRecord {
    id: String,
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default = "default_spark_icon")]
    icon: String,
    #[serde(default = "default_spark_category")]
    category: String,
    #[serde(default)]
    tags: Vec<String>,
    version: u32,
    created_at: i64,
    updated_at: i64,
    #[serde(default)]
    permissions: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    chrome: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    runtime: Option<SparkRuntimeState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    runtime_profile: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    i18n: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    spark_surfaces: Option<Value>,
    #[serde(default)]
    source: SparkSource,
    #[serde(default)]
    compiled_html: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ai_context: Option<Value>,
}

fn default_spark_icon() -> String {
    "sparkles".to_string()
}

fn default_spark_category() -> String {
    "utility".to_string()
}

impl SparkRecord {
    fn market_strict(&self) -> bool {
        self.runtime_profile
            .as_deref()
            .is_some_and(|p| p.eq_ignore_ascii_case("market_strict"))
    }

    fn require_authoring_install(&self) -> Result<(), String> {
        if self.market_strict() {
            Err("This reviewed Spark is isolated. Import a newly reviewed package to change its code or permissions.".into())
        } else {
            Ok(())
        }
    }

    fn compile_for_install(&self, dir: &Path) -> Result<String, String> {
        use flint_spark_runtime::compiler::{
            compile_market_with_request, compile_with_request, SparkCompileRequest,
        };
        use flint_spark_runtime::model::SparkPermissions;

        let source = serde_json::from_value(to_json_value(&self.source)?)
            .map_err(|err| format!("Invalid Spark source: {err}"))?;
        let permissions: SparkPermissions = if self.permissions.is_null() {
            SparkPermissions::default()
        } else if self.market_strict() {
            serde_json::from_value(self.permissions.clone())
                .map_err(|err| format!("Invalid reviewed permissions: {err}"))?
        } else {
            // 非 strict 模式下兼容历史上空值或非对象权限字段，回退默认权限而非退化为无 bridge 裸 HTML
            serde_json::from_value(self.permissions.clone()).unwrap_or_default()
        };
        let request = SparkCompileRequest::from_paths(&self.id, dir, None, "dark");
        if self.market_strict() {
            compile_market_with_request(&source, &permissions, &request)
                .map_err(|err| err.to_string())
        } else {
            compile_with_request(&source, &permissions, &request).map_err(|err| err.to_string())
        }
    }

    fn to_meta_value(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("id".to_string(), json!(self.id));
        obj.insert("name".to_string(), json!(self.name));
        obj.insert("description".to_string(), json!(self.description));
        obj.insert("icon".to_string(), json!(self.icon));
        obj.insert("category".to_string(), json!(self.category));
        obj.insert("tags".to_string(), json!(self.tags));
        obj.insert("version".to_string(), json!(self.version));
        obj.insert("created_at".to_string(), json!(self.created_at));
        obj.insert("updated_at".to_string(), json!(self.updated_at));
        obj.insert("permissions".to_string(), self.permissions.clone());
        if let Some(chrome) = &self.chrome {
            obj.insert("chrome".to_string(), chrome.clone());
        }
        if let Some(rt) = &self.runtime {
            if let Ok(v) = serde_json::to_value(rt) {
                obj.insert("runtime".to_string(), v);
            }
        }
        if let Some(prof) = &self.runtime_profile {
            obj.insert("runtime_profile".to_string(), json!(prof));
        }
        if let Some(i18n) = &self.i18n {
            obj.insert("i18n".to_string(), i18n.clone());
        }
        if let Some(dn) = &self.display_name {
            obj.insert("display_name".to_string(), json!(dn));
        }
        if let Some(surfaces) = &self.spark_surfaces {
            obj.insert("spark_surfaces".to_string(), surfaces.clone());
        }
        Value::Object(obj)
    }
}

fn compute_spark_content_hash(source: &SparkSource) -> String {
    let serialized = serde_json::to_vec(source).unwrap_or_default();
    sha256_hex(&serialized)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkDraftRecord {
    app_id: String,
    draft_id: String,
    source_version: u32,
    status: String,
    created_at: i64,
    updated_at: i64,
    draft_root: String,
    app: SparkRecord,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
enum SparkPermission {
    #[serde(rename = "fs")]
    Fs,
    #[serde(rename = "shell")]
    Shell,
    #[serde(rename = "net")]
    Net,
    #[serde(rename = "flint.items")]
    FlintItems,
    #[serde(rename = "flint.workspace")]
    FlintWorkspace,
    #[serde(rename = "db")]
    Db,
    #[serde(rename = "schedule")]
    Schedule,
}

impl SparkPermission {
    fn description(self) -> &'static str {
        match self {
            Self::Fs => "Read or write local files allowed by the Spark.",
            Self::Shell => "Execute shell commands.",
            Self::Net => "Make outbound network requests.",
            Self::FlintItems => "Read or update durable Flint Items.",
            Self::FlintWorkspace => "Access active Flint workspace metadata and events.",
            Self::Db => "Use the Spark's local persistent database.",
            Self::Schedule => "Schedule background runs or timers.",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
enum FlintBusCapability {
    #[serde(rename = "items.read")]
    ItemsRead,
    #[serde(rename = "items.write")]
    ItemsWrite,
    #[serde(rename = "workspace.read")]
    WorkspaceRead,
    #[serde(rename = "workspace.subscribe")]
    WorkspaceSubscribe,
    #[serde(rename = "schedule.run")]
    ScheduleRun,
}

impl FlintBusCapability {
    fn required_permission(self) -> SparkPermission {
        match self {
            Self::ItemsRead | Self::ItemsWrite => SparkPermission::FlintItems,
            Self::WorkspaceRead | Self::WorkspaceSubscribe => SparkPermission::FlintWorkspace,
            Self::ScheduleRun => SparkPermission::Schedule,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkManifest {
    format_version: u32,
    kind: String,
    id: String,
    name: String,
    version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    entry: String,
    #[serde(default)]
    permissions: Vec<SparkPermission>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    metadata: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_revision: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkSnapshotSummary {
    version_id: String,
    spark_id: String,
    revision: u32,
    reason: String,
    content_hash: String,
    created_at_ms: i64,
    file_count: usize,
    total_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkSnapshotFile {
    path: String,
    sha256: String,
    bytes: u64,
    mode: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkSnapshotVersion {
    version_id: String,
    spark_id: String,
    revision: u32,
    reason: String,
    content_hash: String,
    created_at_ms: i64,
    files: Vec<SparkSnapshotFile>,
    omitted: Vec<String>,
    total_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkRollbackResult {
    spark_id: String,
    target_version_id: String,
    safety_version_id: String,
    restored_files: Vec<String>,
    removed_files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkImportFile {
    path: String,
    bytes: u64,
    mode: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkPermissionReview {
    permission: SparkPermission,
    description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkImportReview {
    archive_path: String,
    archive_sha256: String,
    manifest: SparkManifest,
    files: Vec<SparkImportFile>,
    total_bytes: u64,
    permissions: Vec<SparkPermissionReview>,
    warnings: Vec<String>,
    requires_permission_approval: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkBundleExportResult {
    archive_path: String,
    archive_sha256: String,
    manifest: SparkManifest,
    file_count: usize,
    total_bytes: u64,
    stripped_paths: Vec<String>,
    warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkImportResult {
    spark_id: String,
    install_path: String,
    archive_sha256: String,
    files: Vec<String>,
    permissions: Vec<SparkPermission>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkBundleArchiveFile {
    path: String,
    // Optional for v1 archives produced before per-file digests were emitted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
    content_base64: String,
    bytes: u64,
    mode: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkBundleArchive {
    format_version: u32,
    manifest: SparkManifest,
    files: Vec<SparkBundleArchiveFile>,
}

#[derive(Debug, Clone)]
struct ReviewedSparkBundle {
    review: SparkImportReview,
    issued_at: Instant,
    // Only validated application payloads from the exact bytes shown for review.
    payloads: BTreeMap<String, Vec<u8>>,
}

// JSON bundles are not the runtime crate's ZIP format. Share its size limits and
// portable path rules, but validate the JSON file table before issuing a review.
fn portable_bundle_path(path: &str) -> bool {
    flint_spark_runtime::types::is_safe_spark_relative_path(path)
        // Avoid normalization/case-folding aliases and DOS short names.
        && !path.contains('~')
        && path.split('/').all(|part| {
            let stem = part.split('.').next().unwrap_or_default().trim_end().to_ascii_lowercase();
            !matches!(stem.as_str(), "con" | "prn" | "aux" | "nul" | "conin$" | "conout$" | "clock$")
                && !(stem.len() == 4 && (stem.starts_with("com") || stem.starts_with("lpt"))
                    && stem.as_bytes()[3].is_ascii_digit())
        })
}

// Legacy exports contain host records beside source. Validate their bytes but
// never extract records, compiled output, package metadata, history or host state.
fn bundle_payload_path(path: &str, entry: &str) -> Result<bool, String> {
    let lower = path.to_ascii_lowercase();
    let first = lower.split('/').next().unwrap_or_default();
    if excluded_snapshot_path(path) {
        return Err(format!("Spark bundle contains a host data path: '{path}'"));
    }
    if matches!(
        first,
        "spark.json" | "meta.json" | "manifest.json" | "compiled.html"
    ) {
        if path != first || path == entry {
            return Err(format!(
                "Invalid use of reserved Spark bundle path: '{path}'"
            ));
        }
        return Ok(false);
    }
    for dir in ["source", "assets"] {
        if first == dir && !path.starts_with(&format!("{dir}/")) {
            return Err(format!("Invalid Spark bundle directory: '{path}'"));
        }
    }
    for file in [
        "source/index.html",
        "source/ui.js",
        "source/styles.css",
        "source/worker.js",
    ] {
        if lower == file {
            return if path == file {
                Ok(true)
            } else {
                Err(format!("Aliased Spark source: '{path}'"))
            };
        }
        if lower.starts_with(&format!("{file}/")) {
            return Err(format!("Invalid Spark source directory: '{path}'"));
        }
    }
    Ok(path == entry || path.starts_with("assets/"))
}

fn inspect_daemon_bundle(archive_path: String) -> Result<ReviewedSparkBundle, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use flint_spark_runtime::bundle::{SparkBundleImporter, SparkBundleLimits};
    let limits = SparkBundleLimits::default();
    let bytes = SparkBundleImporter::new(limits.clone())
        .read_archive_bytes(Path::new(&archive_path))
        .map_err(|e| format!("Failed to read Spark bundle: {e}"))?;
    let archive_sha256 = sha256_hex(&bytes);
    let SparkBundleArchive {
        format_version,
        mut manifest,
        files: archive_files,
    } = serde_json::from_slice(&bytes).map_err(|e| format!("Invalid Spark bundle archive: {e}"))?;
    if format_version != 1 || manifest.format_version != 1 || manifest.kind != "spark" {
        return Err("Unsupported Spark bundle format".into());
    }
    if !flint_spark_runtime::types::validate_spark_id(&manifest.id)
        || !portable_bundle_path(&manifest.id)
    {
        return Err(format!("Invalid spark id in bundle: '{}'", manifest.id));
    }
    if !portable_bundle_path(&manifest.entry)
        || !manifest.entry.to_ascii_lowercase().ends_with(".html")
    {
        return Err(format!("Invalid Spark HTML entry: '{}'", manifest.entry));
    }
    if archive_files.len() > limits.max_files {
        return Err("Too many files in Spark bundle".into());
    }
    // Manifest extension values are not reviewed runtime policy.
    manifest.metadata.clear();
    if serde_json::to_vec(&manifest)
        .map_err(|e| e.to_string())?
        .len() as u64
        > limits.max_manifest_bytes
    {
        return Err("Spark manifest exceeds byte limit".into());
    }
    let mut seen_permissions = HashSet::new();
    manifest.permissions.retain(|p| seen_permissions.insert(*p));
    // Shares the export/snapshot rule for duplicate files, file/directory
    // conflicts and inconsistent spelling of any parent directory.
    validate_snapshot_names(archive_files.iter().map(|file| file.path.as_str()))?;
    let mut payloads = BTreeMap::new();
    let mut files = Vec::new();
    let mut warnings = Vec::new();
    let mut total_bytes = 0u64;
    for file in &archive_files {
        if !portable_bundle_path(&file.path) {
            return Err(format!("Invalid Spark bundle path: '{}'", file.path));
        }
        // Accept ordinary permission bits, with or without S_IFREG. Never apply them.
        if !matches!(file.mode & !0o777, 0 | 0o100000) {
            return Err(format!("Invalid Spark bundle file mode: '{}'", file.path));
        }
        if file.bytes > limits.max_file_bytes
            || file.content_base64.len() as u64 != file.bytes.div_ceil(3) * 4
        {
            return Err(format!("Invalid Spark bundle file length: '{}'", file.path));
        }
        let data = STANDARD
            .decode(&file.content_base64)
            .map_err(|e| format!("Invalid base64 for '{}': {e}", file.path))?;
        if file
            .sha256
            .as_ref()
            .is_some_and(|expected| !sha256_hex(&data).eq_ignore_ascii_case(expected))
        {
            return Err(format!("Spark bundle checksum mismatch: '{}'", file.path));
        }
        if data.len() as u64 != file.bytes {
            return Err(format!("Spark bundle byte count mismatch: '{}'", file.path));
        }
        total_bytes += file.bytes; // bounded above by max_files * max_file_bytes
        if total_bytes > limits.max_total_bytes {
            return Err("Spark bundle exceeds total byte limit".into());
        }
        if bundle_payload_path(&file.path, &manifest.entry)? {
            payloads.insert(file.path.clone(), data);
        } else {
            warnings.push(format!("Not installed: {}", file.path));
        }
        files.push(SparkImportFile {
            path: file.path.clone(),
            bytes: file.bytes,
            mode: file.mode,
        });
    }
    let entry = payloads
        .get(&manifest.entry)
        .ok_or_else(|| format!("Missing Spark bundle entry: '{}'", manifest.entry))?;
    if std::str::from_utf8(entry)
        .map_err(|_| "Spark bundle entry is not UTF-8")?
        .trim()
        .is_empty()
    {
        return Err(format!("Empty Spark bundle entry: '{}'", manifest.entry));
    }
    let permissions: Vec<_> = manifest
        .permissions
        .iter()
        .map(|&p| SparkPermissionReview {
            permission: p,
            description: p.description().to_owned(),
        })
        .collect();
    Ok(ReviewedSparkBundle {
        issued_at: Instant::now(),
        review: SparkImportReview {
            archive_path,
            archive_sha256,
            manifest,
            files,
            total_bytes,
            warnings,
            requires_permission_approval: !permissions.is_empty(),
            permissions,
        },
        payloads,
    })
}

fn market_record(
    reviewed: &ReviewedSparkBundle,
    granted: &[SparkPermission],
    destination: &Path,
) -> Result<SparkRecord, String> {
    use flint_spark_runtime::{compile_market_with_request, SparkCompileRequest};
    let manifest = &reviewed.review.manifest;
    let read_text = |path: &str| -> Result<String, String> {
        reviewed
            .payloads
            .get(path)
            .map(|bytes| std::str::from_utf8(bytes).map(str::to_owned))
            .transpose()
            .map_err(|e| format!("Invalid UTF-8 in '{path}': {e}"))
            .map(Option::unwrap_or_default)
    };
    let src = flint_spark_runtime::model::SparkSource {
        html: read_text(&manifest.entry)?,
        css: read_text("source/styles.css")?,
        ui_js: read_text("source/ui.js")?,
        worker_js: read_text("source/worker.js")?,
        ..Default::default()
    };
    if src.html.trim().is_empty() {
        return Err("Spark entry has no HTML".into());
    }
    // Category approval is not approval of arbitrary paths, domains or commands.
    // No scoped allowances can be derived from this manifest format.
    let mut permissions = json!({ "node": { "enabled": false } });
    for grant in granted {
        match grant {
            SparkPermission::Fs => permissions["fs"] = json!({ "read": [], "write": [] }),
            SparkPermission::Shell => permissions["shell"] = json!({ "allow": [] }),
            SparkPermission::Net => permissions["net"] = json!({ "allow": [] }),
            SparkPermission::Db => permissions["db"] = json!(true),
            SparkPermission::FlintItems => permissions["flint.items"] = json!(true),
            SparkPermission::FlintWorkspace => permissions["flint.workspace"] = json!(true),
            SparkPermission::Schedule => permissions["schedule"] = json!(true),
        }
    }
    let policy: SparkPermissions = serde_json::from_value(permissions.clone())
        .map_err(|e| format!("Invalid host-generated Spark policy: {e}"))?;
    let request = SparkCompileRequest::from_paths(&manifest.id, destination, None, "dark");
    let compiled_html = compile_market_with_request(&src, &policy, &request)
        .map_err(|e| format!("Spark failed strict marketplace compilation: {e}"))?;
    let now = now_ms();
    Ok(SparkRecord {
        id: manifest.id.clone(),
        name: manifest.name.clone(),
        description: manifest.description.clone().unwrap_or_default(),
        icon: manifest.icon.clone().unwrap_or_else(default_spark_icon),
        category: default_spark_category(),
        tags: Vec::new(),
        version: 1,
        created_at: now,
        updated_at: now,
        permissions,
        chrome: None,
        runtime: None,
        runtime_profile: Some("market_strict".into()),
        i18n: None,
        display_name: None,
        spark_surfaces: None,
        source: SparkSource {
            html: src.html,
            css: src.css,
            ui_js: src.ui_js,
            worker_js: src.worker_js,
            ..Default::default()
        },
        compiled_html,
        ai_context: None,
    })
}

struct SparkImportStage(PathBuf);

impl SparkImportStage {
    fn create(root: &Path) -> Result<Self, String> {
        let path = root.join(format!(".spark-import-{}", Uuid::new_v4()));
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        // Atomic mkdir: never adopt or clean up someone else's stage.
        builder
            .create(&path)
            .map_err(|e| format!("Failed to create Spark staging directory: {e}"))?;
        Ok(Self(path))
    }
}

impl Drop for SparkImportStage {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

// std::fs::rename may replace an existing empty directory. Request exclusive
// publication from the filesystem, not just from the in-process CRUD gate.
fn publish_new_spark(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn MoveFileW(existing: *const u16, new: *const u16) -> i32;
        }
        let wide = |p: &Path| -> std::io::Result<Vec<u16>> {
            let mut units: Vec<_> = p.as_os_str().encode_wide().collect();
            if units.contains(&0) {
                return Err(std::io::ErrorKind::InvalidInput.into());
            }
            units.push(0);
            Ok(units)
        };
        let (from, to) = (wide(from)?, wide(to)?);
        // SAFETY: both arguments are live, NUL-terminated Windows path strings.
        if unsafe { MoveFileW(from.as_ptr(), to.as_ptr()) } != 0 {
            return Ok(());
        }
        Err(std::io::Error::last_os_error())
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        use std::ffi::{c_char, c_int, CString};
        use std::os::unix::ffi::OsStrExt;
        let from = CString::new(from.as_os_str().as_bytes())?;
        let to = CString::new(to.as_os_str().as_bytes())?;
        #[cfg(target_os = "linux")]
        let rc = {
            unsafe extern "C" {
                fn renameat2(
                    fd: c_int,
                    old: *const c_char,
                    fd2: c_int,
                    new: *const c_char,
                    flags: u32,
                ) -> c_int;
            }
            // SAFETY: valid C strings; AT_FDCWD and RENAME_NOREPLACE are Linux ABI constants.
            unsafe { renameat2(-100, from.as_ptr(), -100, to.as_ptr(), 1) }
        };
        #[cfg(target_os = "macos")]
        let rc = {
            unsafe extern "C" {
                fn renamex_np(old: *const c_char, new: *const c_char, flags: u32) -> c_int;
            }
            // SAFETY: valid C strings; RENAME_EXCL is the Darwin no-replace flag.
            unsafe { renamex_np(from.as_ptr(), to.as_ptr(), 4) }
        };
        if rc == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        let _ = (from, to);
        Err(std::io::ErrorKind::Unsupported.into())
    }
}

fn install_reviewed_bundle(
    root: &Path,
    reviewed: ReviewedSparkBundle,
    approved: Vec<SparkPermission>,
) -> Result<SparkImportResult, String> {
    let manifest = &reviewed.review.manifest;
    let mut granted = Vec::new();
    for &declared in &manifest.permissions {
        if !approved.contains(&declared) {
            return Err(format!(
                "Spark bundle requires unapproved permission: {declared:?}"
            ));
        }
        granted.push(declared);
    }
    let (root, _) = flint_spark_runtime::snapshots::inspect_snapshot_path(root)
        .map_err(|e| format!("Invalid Spark installation root: {e}"))?;
    fs::create_dir_all(&root)
        .map_err(|e| format!("Failed to create Spark installation root: {e}"))?;
    let destination = root.join(&manifest.id);
    match fs::symlink_metadata(&destination) {
        Ok(_) => return Err(format!("Spark '{}' is already installed", manifest.id)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("Cannot inspect Spark destination: {e}")),
    }
    let stage = SparkImportStage::create(&root)?;
    // Rename a child; the guard always owns its unique, still-existing parent.
    let app = stage.0.join(&manifest.id);
    fs::create_dir(&app).map_err(|e| format!("Failed to create staged Spark: {e}"))?;
    for (path, bytes) in &reviewed.payloads {
        let dst = app.join(path);
        fs::create_dir_all(dst.parent().ok_or("Invalid staged file path")?)
            .map_err(|e| format!("Failed to create directory for '{path}': {e}"))?;
        // Catch aliases as interpreted by the actual target filesystem (not
        // just by our portable name table); never truncate another entry.
        use std::io::Write as _;
        fs::File::create_new(dst)
            .and_then(|mut f| f.write_all(bytes))
            .map_err(|e| format!("Failed to stage '{path}': {e}"))?;
    }
    let app = snapshot_spark_root(&stage.0, &manifest.id)?;
    for (path, approved_bytes) in &reviewed.payloads {
        if read_snapshot_file(&app, path)? != *approved_bytes {
            return Err(format!("Staged file differs from Spark review: '{path}'"));
        }
    }
    // Compile only after every publishable file, including the selected
    // entry, has been checked against its reviewed bytes in the actual stage.
    let record = market_record(&reviewed, &granted, &destination)?;
    save_json_struct(&app.join("manifest.json"), manifest)?;
    save_json_struct(&app.join("spark.json"), &record)?;
    fs::write(app.join("compiled.html"), &record.compiled_html)
        .map_err(|e| format!("Failed to stage compiled Spark: {e}"))?;
    publish_new_spark(&app, &destination).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            format!("Spark '{}' is already installed", manifest.id)
        } else {
            format!("Failed to publish Spark '{}': {e}", manifest.id)
        }
    })?;
    Ok(SparkImportResult {
        spark_id: manifest.id.clone(),
        install_path: destination.to_string_lossy().into_owned(),
        archive_sha256: reviewed.review.archive_sha256,
        files: reviewed.payloads.into_keys().collect(),
        permissions: granted,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkPipState {
    app_id: String,
    title: String,
    url: String,
    corner: String,
    width: Option<u32>,
    height: Option<u32>,
    visible: bool,
}

// ============================================================================
// Section 6 DTOs: Desktop Cards
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopCardRecord {
    id: String,
    title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    accent: Option<String>,
    template: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    data: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    data_source: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    link: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    size: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    position: Option<Value>,
    visible: bool,
    always_on_top: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    desktop_pinned: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    desktop_pin_failure: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    desktop_pinning_supported: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    origin: Option<Value>,
    created_at_ms: i64,
    updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_data: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedDesktopCards {
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default)]
    cards: Vec<DesktopCardRecord>,
}

impl Default for PersistedDesktopCards {
    fn default() -> Self {
        Self {
            enabled: true,
            cards: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopCardList {
    enabled: bool,
    cards: Vec<DesktopCardRecord>,
    desktop_pinning_supported: bool,
}

// ============================================================================
// Section 7 DTOs: Computer Use / Slipwing / Fingerprint Browser / Peer Host
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ComputerUseStatusResponse {
    computer_use_enabled: bool,
    accessibility_granted: bool,
    screen_capture_granted: bool,
    platform_note: Option<String>,
    slipwing: Option<SlipwingStatusPayload>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeerHostInvokeResult {
    ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    value: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

// ============================================================================
// Pure-Rust Base64 Decoder
// ============================================================================

fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf = [0u8; 4];
    let mut count = 0usize;
    let mut pad = 0usize;

    for byte in input.bytes() {
        if byte.is_ascii_whitespace() {
            continue;
        }
        let val = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => {
                pad += 1;
                0
            }
            other => return Err(format!("Invalid base64 byte: 0x{other:02x}")),
        };
        buf[count] = val;
        count += 1;
        if count == 4 {
            let n = (u32::from(buf[0]) << 18)
                | (u32::from(buf[1]) << 12)
                | (u32::from(buf[2]) << 6)
                | u32::from(buf[3]);
            out.push(((n >> 16) & 0xFF) as u8);
            if pad < 2 {
                out.push(((n >> 8) & 0xFF) as u8);
            }
            if pad < 1 {
                out.push((n & 0xFF) as u8);
            }
            count = 0;
            pad = 0;
        }
    }
    if count != 0 {
        return Err("Invalid base64 input length".to_string());
    }
    Ok(out)
}

// ============================================================================
// Runtime Probing Helpers (Docker, WSL)
// ============================================================================

#[cfg(target_os = "windows")]
fn decode_wsl_output(bytes: &[u8]) -> String {
    // Windows `wsl.exe -l -q` outputs UTF-16LE with NUL bytes between ASCII chars.
    let has_nul = bytes.contains(&0);
    if has_nul && bytes.len() >= 2 {
        let start = if bytes.starts_with(&[0xFF, 0xFE]) {
            2
        } else {
            0
        };
        let u16s: Vec<u16> = bytes[start..]
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        String::from_utf16_lossy(&u16s)
    } else {
        String::from_utf8_lossy(bytes)
            .trim_start_matches('\u{feff}')
            .to_string()
    }
}

async fn discover_wsl_distributions() -> WslDistributions {
    #[cfg(not(target_os = "windows"))]
    {
        WslDistributions {
            supported: false,
            distributions: Vec::new(),
        }
    }
    #[cfg(target_os = "windows")]
    {
        match Command::new("wsl.exe").args(["-l", "-q"]).output().await {
            Ok(out) if out.status.success() => {
                let text = decode_wsl_output(&out.stdout);
                let distributions: Vec<String> = text
                    .lines()
                    .map(|l| l.trim().trim_matches('\0').to_string())
                    .filter(|l| !l.is_empty())
                    .collect();
                WslDistributions {
                    supported: true,
                    distributions,
                }
            }
            _ => WslDistributions {
                supported: true,
                distributions: Vec::new(),
            },
        }
    }
}

fn parse_docker_ps_output(stdout: &str) -> Vec<DockerContainerInfo> {
    stdout
        .lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                return None;
            }
            let cols: Vec<&str> = trimmed.split('\t').collect();
            if cols.len() < 5 {
                return None;
            }
            Some(DockerContainerInfo {
                id: cols[0].trim().to_string(),
                name: cols[1].trim().to_string(),
                image: cols[2].trim().to_string(),
                status: cols[3].trim().to_string(),
                state: cols[4].trim().to_string(),
            })
        })
        .collect()
}

fn valid_ssh_host(host: &str) -> bool {
    let ipv6 = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    ipv6.parse::<std::net::Ipv6Addr>().is_ok()
        || (!host.is_empty()
            && !host.starts_with('-')
            && host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_')))
}

fn valid_ssh_user(user: &str) -> bool {
    !user.starts_with('-')
        && user
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

fn valid_jump(jump: &str) -> bool {
    jump.split(',').all(|item| {
        let (user, addr) = item.split_once('@').unwrap_or(("", item));
        if !valid_ssh_user(user) || item.starts_with('@') {
            return false;
        }
        let (host, port) = if addr.starts_with('[') {
            let Some(end) = addr.find(']') else {
                return false;
            };
            let rest = &addr[end + 1..];
            if !rest.is_empty() && !rest.starts_with(':') {
                return false;
            }
            (&addr[..=end], rest.strip_prefix(':'))
        } else {
            addr.split_once(':')
                .map_or((addr, None), |(h, p)| (h, Some(p)))
        };
        valid_ssh_host(host)
            && port.is_none_or(|p| {
                !p.is_empty()
                    && p.bytes().all(|b| b.is_ascii_digit())
                    && p.parse::<u16>().is_ok_and(|n| n > 0)
            })
    })
}

fn validate_ssh_endpoint(
    host: &str,
    username: &str,
    port: u16,
    jump: Option<&str>,
) -> std::io::Result<()> {
    if !valid_ssh_host(host)
        || !valid_ssh_user(username)
        || port == 0
        || jump
            .filter(|j| !j.is_empty())
            .is_some_and(|j| !valid_jump(j))
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Invalid SSH endpoint",
        ));
    }
    Ok(())
}

fn build_ssh_base_args(
    host: &str,
    port: u16,
    username: &str,
    identity_file: Option<&str>,
    proxy_jump: Option<&str>,
) -> std::io::Result<Vec<String>> {
    validate_ssh_endpoint(host, username, port, proxy_jump)?;
    let mut args = vec![
        "-o".to_string(),
        "BatchMode=yes".to_string(),
        "-o".to_string(),
        "ConnectTimeout=5".to_string(),
        "-o".to_string(),
        "StrictHostKeyChecking=accept-new".to_string(),
        "-p".to_string(),
        port.to_string(),
    ];
    if let Some(key) = identity_file.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("-i".to_string());
        args.push(key.to_string());
    }
    if let Some(jump) = proxy_jump.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("-J".to_string());
        args.push(jump.to_string());
    }
    if !username.is_empty() {
        args.extend(["-l".into(), username.into()]);
    }
    args.extend(["--".into(), host.into()]);
    Ok(args)
}

async fn run_active_ssh_command(
    transport: &ActiveSshTransport,
    command: &str,
) -> Result<(String, String, i32), String> {
    match transport {
        ActiveSshTransport::Local => {
            #[cfg(target_os = "windows")]
            let output = Command::new("cmd")
                .args(["/C", command])
                .output()
                .await
                .map_err(|err| format!("Failed to execute local command: {err}"))?;
            #[cfg(not(target_os = "windows"))]
            let output = Command::new("sh")
                .args(["-c", command])
                .output()
                .await
                .map_err(|err| format!("Failed to execute local command: {err}"))?;
            Ok((
                String::from_utf8_lossy(&output.stdout).into_owned(),
                String::from_utf8_lossy(&output.stderr).into_owned(),
                output.status.code().unwrap_or(-1),
            ))
        }
        ActiveSshTransport::OpenSsh {
            host,
            port,
            username,
            identity_file,
            proxy_jump,
        } => {
            let mut args = build_ssh_base_args(
                host,
                *port,
                username,
                identity_file.as_deref(),
                proxy_jump.as_deref(),
            )
            .map_err(|e| e.to_string())?;
            args.push(command.to_string());
            // A one-shot probe must never inherit the daemon's NDJSON stdin.
            // Streaming transfers and forwards manage their own pipes.
            let output = process_manager::create_tokio_command("ssh")
                .args(&args)
                .stdin(Stdio::null())
                .kill_on_drop(true)
                .output()
                .await
                .map_err(|err| format!("Failed to launch ssh client: {err}"))?;
            Ok((
                String::from_utf8_lossy(&output.stdout).into_owned(),
                String::from_utf8_lossy(&output.stderr).into_owned(),
                output.status.code().unwrap_or(-1),
            ))
        }
        ActiveSshTransport::LocalDocker {
            docker_path,
            container_name,
            user,
        } => {
            let bin = if docker_path.trim().is_empty() {
                "docker"
            } else {
                docker_path.trim()
            };
            let mut cmd = Command::new(bin);
            cmd.arg("exec");
            if let Some(u) = user.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                cmd.args(["-u", u]);
            }
            cmd.args([container_name.as_str(), "sh", "-c", command]);
            let output = cmd
                .output()
                .await
                .map_err(|err| format!("Failed to run docker exec: {err}"))?;
            Ok((
                String::from_utf8_lossy(&output.stdout).into_owned(),
                String::from_utf8_lossy(&output.stderr).into_owned(),
                output.status.code().unwrap_or(-1),
            ))
        }
        ActiveSshTransport::Wsl { distribution, user } => {
            let mut cmd = Command::new("wsl.exe");
            cmd.args(["-d", distribution.as_str()]);
            if let Some(u) = user.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                cmd.args(["-u", u]);
            }
            cmd.args(["--", "sh", "-c", command]);
            let output = cmd
                .output()
                .await
                .map_err(|err| format!("Failed to run wsl.exe: {err}"))?;
            Ok((
                String::from_utf8_lossy(&output.stdout).into_owned(),
                String::from_utf8_lossy(&output.stderr).into_owned(),
                output.status.code().unwrap_or(-1),
            ))
        }
    }
}

fn transport_command(transport: &ActiveSshTransport, command: &str) -> std::io::Result<Command> {
    Ok(match transport {
        ActiveSshTransport::Local => {
            #[cfg(target_os = "windows")]
            {
                let mut c = process_manager::create_tokio_command("cmd");
                c.args(["/C", command]);
                c
            }
            #[cfg(not(target_os = "windows"))]
            {
                let mut c = process_manager::create_tokio_command("sh");
                c.args(["-c", command]);
                c
            }
        }
        ActiveSshTransport::OpenSsh {
            host,
            port,
            username,
            identity_file,
            proxy_jump,
        } => {
            let mut args = build_ssh_base_args(
                host,
                *port,
                username,
                identity_file.as_deref(),
                proxy_jump.as_deref(),
            )?;
            args.push(command.to_string());
            let mut c = process_manager::create_tokio_command("ssh");
            c.args(&args);
            c
        }
        ActiveSshTransport::LocalDocker {
            docker_path,
            container_name,
            user,
        } => {
            let bin = if docker_path.trim().is_empty() {
                "docker"
            } else {
                docker_path.trim()
            };
            let mut c = process_manager::create_tokio_command(bin);
            c.args(["exec", "-i"]);
            if let Some(u) = user.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                c.args(["-u", u]);
            }
            c.args([container_name.as_str(), "sh", "-c", command]);
            c
        }
        ActiveSshTransport::Wsl { distribution, user } => {
            let mut c = process_manager::create_tokio_command("wsl.exe");
            c.args(["-d", distribution.as_str()]);
            if let Some(u) = user.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                c.args(["-u", u]);
            }
            c.args(["--", "sh", "-c", command]);
            c
        }
    })
}

async fn run_active_ssh_command_with_stdin(
    transport: &ActiveSshTransport,
    command: &str,
    stdin_bytes: &[u8],
    timeout: Duration,
) -> Result<(String, String, i32), String> {
    run_transport_child(
        transport_command(transport, command).map_err(|e| e.to_string())?,
        stdin_bytes,
        timeout,
    )
    .await
}

async fn run_transport_child(
    mut cmd: Command,
    stdin_bytes: &[u8],
    timeout: Duration,
) -> Result<(String, String, i32), String> {
    cmd.kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|err| format!("Failed to spawn remote transport command: {err}"))?;
    let mut stdin = child.stdin.take().ok_or("Remote stdin unavailable")?;
    // Drain both output pipes while writing, and bound the write as well as
    // the wait. Dropping the future on timeout kills the transport process.
    async fn bounded(pipe: impl AsyncRead + Unpin, limit: usize) -> std::io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        pipe.take((limit + 1) as u64)
            .read_to_end(&mut bytes)
            .await?;
        if bytes.len() > limit {
            return Err(std::io::Error::other(format!(
                "Remote response exceeded {limit} bytes"
            )));
        }
        Ok(bytes)
    }
    let stdout = child.stdout.take().expect("piped command stdout");
    let stderr = child.stderr.take().expect("piped command stderr");
    let (_, status, out, err) = tokio::time::timeout(timeout, async {
        tokio::try_join!(
            async {
                stdin.write_all(stdin_bytes).await?;
                stdin.shutdown().await?;
                drop(stdin);
                Ok(())
            },
            child.wait(),
            bounded(stdout, 16 * 1024 * 1024),
            bounded(stderr, 64 * 1024)
        )
    })
    .await
    .map_err(|_| format!("Remote command timed out after {}s", timeout.as_secs()))?
    .map_err(|err| format!("Remote command I/O failed: {err}"))?;
    Ok((
        String::from_utf8_lossy(&out).into_owned(),
        String::from_utf8_lossy(&err).into_owned(),
        status.code().unwrap_or(-1),
    ))
}

fn read_local_tree(path: &Path, remaining_depth: usize) -> Result<RemoteTreeNode, String> {
    let meta = fs::metadata(path)
        .map_err(|err| format!("Failed to inspect '{}': {err}", path.display()))?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::to_string)
        .unwrap_or_else(|| path.to_string_lossy().into_owned());
    let is_dir = meta.is_dir();
    let children = if is_dir && remaining_depth > 0 {
        let mut items = Vec::new();
        if let Ok(entries) = fs::read_dir(path) {
            for entry in entries.flatten() {
                if let Ok(node) = read_local_tree(&entry.path(), remaining_depth - 1) {
                    items.push(node);
                }
            }
        }
        items.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name)));
        Some(items)
    } else if is_dir {
        Some(Vec::new())
    } else {
        None
    };

    Ok(RemoteTreeNode {
        name,
        path: path.to_string_lossy().into_owned(),
        is_dir,
        children,
    })
}

// ============================================================================

struct TransferSet {
    // Stop token and completion signal. A Stop RPC for a running transfer
    // resolves after its child has been reaped and staging has been unwound.
    active: HashMap<String, (CancellationToken, CancellationToken)>,
    early: BoundedLruSet<String>,
    closed: bool,
}

impl Default for TransferSet {
    fn default() -> Self {
        Self {
            active: HashMap::new(),
            early: BoundedLruSet::new(MAX_CANCELLED_TRANSFERS),
            closed: false,
        }
    }
}

impl TransferSet {
    fn cancel(&mut self, id: String) -> Option<CancellationToken> {
        if let Some((stop, done)) = self.active.get(&id) {
            stop.cancel();
            Some(done.clone())
        } else {
            self.early.insert(id);
            None
        }
    }
}

struct ActiveTransfer<'a> {
    registry: &'a std::sync::Mutex<TransferSet>,
    id: String,
    token: CancellationToken,
    events: &'a DaemonEventBus,
    upload: bool,
}

impl Drop for ActiveTransfer<'_> {
    fn drop(&mut self) {
        if let Some((_, done)) = self
            .registry
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .active
            .remove(&self.id)
        {
            done.cancel();
        }
    }
}

fn cancelled_transfer() -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::Interrupted, "Transfer cancelled")
}

impl<'a> ActiveTransfer<'a> {
    fn register(
        registry: &'a std::sync::Mutex<TransferSet>,
        id: String,
        events: &'a DaemonEventBus,
        upload: bool,
    ) -> Result<Self, String> {
        let mut set = registry.lock().unwrap_or_else(|p| p.into_inner());
        if set.closed || set.early.remove(&id) {
            return Err(cancelled_transfer().to_string());
        }
        if set.active.contains_key(&id) {
            return Err(format!("Transfer '{id}' is already active"));
        }
        let token = CancellationToken::new();
        set.active
            .insert(id.clone(), (token.clone(), CancellationToken::new()));
        Ok(Self {
            registry,
            id,
            token,
            events,
            upload,
        })
    }

    fn check(&self) -> std::io::Result<()> {
        if self.token.is_cancelled() {
            Err(cancelled_transfer())
        } else {
            Ok(())
        }
    }

    fn progress(&self, n: u64, total: u64) {
        let (event, key) = if self.upload {
            ("upload_progress", "uploaded")
        } else {
            ("download_progress", "downloaded")
        };
        self.events.emit(
            event,
            json!({ "transferId": self.id, (key): n, "total": total }),
        );
    }

    async fn copy(
        &self,
        mut src: impl AsyncRead + Unpin,
        mut dst: impl AsyncWrite + Unpin,
        total: u64,
    ) -> std::io::Result<u64> {
        let copy = async {
            let mut buf = vec![0; 64 * 1024];
            let mut copied = 0;
            let mut last = None::<Instant>;
            loop {
                self.check()?;
                let n = src.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                dst.write_all(&buf[..n]).await?;
                copied += n as u64;
                if last.is_none_or(|t| t.elapsed() >= Duration::from_millis(100)) {
                    self.progress(copied, total);
                    last = Some(Instant::now());
                }
            }
            dst.flush().await?;
            Ok(copied)
        };
        tokio::select! {
            biased;
            _ = self.token.cancelled() => Err(cancelled_transfer()),
            result = copy => result,
        }
    }
}

// The lock is on the transfer registry (not the target inode). Cancellation
// and the final, synchronous rename have a single publication order.
struct LocalTransferPart(PathBuf);

struct LocalTreePart(PathBuf);
impl Drop for LocalTreePart {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

impl Drop for LocalTransferPart {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

impl LocalTransferPart {
    async fn create(target: &Path) -> std::io::Result<(Self, tokio::fs::File)> {
        let parent = target
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        tokio::fs::create_dir_all(parent).await?;
        let path = parent.join(format!(".flint-transfer-{}.part", Uuid::new_v4()));
        // Open and construct the guard together; an abandoned asynchronous
        // open must not leak a newly-created file after its future is dropped.
        tokio::task::spawn_blocking(move || {
            let mut options = fs::OpenOptions::new();
            options.create_new(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let file = options.open(&path)?;
            Ok((Self(path), tokio::fs::File::from_std(file)))
        })
        .await?
    }

    fn publish(self, target: &Path, transfer: &ActiveTransfer<'_>) -> std::io::Result<()> {
        let _guard = transfer.registry.lock().unwrap_or_else(|p| p.into_inner());
        transfer.check()?;
        fs::rename(&self.0, target)
    }
}

enum TransferPipe<'a> {
    Upload(&'a mut tokio::fs::File),
    Download(&'a mut tokio::fs::File),
}

impl ActiveTransfer<'_> {
    // A pipe can be stalled in either direction (or the child can idle after
    // closing it). Cancel the *whole* operation, then kill and reap the child
    // before reporting that the transfer ended.
    async fn pipe(
        &self,
        mut cmd: Command,
        direction: TransferPipe<'_>,
        total: u64,
    ) -> std::io::Result<u64> {
        self.check()?;
        let upload = matches!(direction, TransferPipe::Upload(_));
        let mut child = cmd
            .kill_on_drop(true)
            .stdin(if upload {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(if upload {
                Stdio::null()
            } else {
                Stdio::piped()
            })
            .stderr(Stdio::piped())
            .spawn()?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let mut stderr = child.stderr.take().expect("piped transfer stderr");
        let stream = async {
            match direction {
                TransferPipe::Upload(src) => {
                    self.copy(src, stdin.expect("piped upload stdin"), total)
                        .await
                }
                TransferPipe::Download(dst) => {
                    self.copy(stdout.expect("piped download stdout"), dst, total)
                        .await
                }
            }
        };
        let diagnostic = async {
            let mut detail = Vec::new();
            (&mut stderr).take(4096).read_to_end(&mut detail).await?;
            tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await?;
            Ok(detail)
        };
        let result = tokio::select! {
            biased;
            _ = self.token.cancelled() => Err(cancelled_transfer()),
            result = async { tokio::try_join!(stream, child.wait(), diagnostic) } => result,
        };
        match result {
            Ok((count, status, _)) if status.success() => Ok(count),
            Ok((_, status, detail)) => Err(std::io::Error::other(format!(
                "transport exited with {status}: {}",
                String::from_utf8_lossy(&detail).trim()
            ))),
            Err(err) => {
                if let Err(kill_error) = child.kill().await {
                    if child.try_wait()?.is_none() {
                        return Err(std::io::Error::other(format!(
                            "Could not stop transfer process: {kill_error}"
                        )));
                    }
                }
                Err(err)
            }
        }
    }

    async fn download_command(&self, cmd: Command, local: &Path) -> std::io::Result<u64> {
        let (part, mut file) = LocalTransferPart::create(local).await?;
        let n = self.pipe(cmd, TransferPipe::Download(&mut file), 0).await?;
        drop(file);
        part.publish(local, self)?;
        Ok(n)
    }

    async fn local_file(&self, src: &Path, dst: &Path) -> std::io::Result<u64> {
        if !tokio::fs::metadata(src).await?.is_file() {
            return Err(std::io::Error::other("Expected a regular file"));
        }
        let mut reader = tokio::fs::File::open(src).await?;
        let size = reader.metadata().await?.len();
        let (part, mut writer) = LocalTransferPart::create(dst).await?;
        let n = self.copy(&mut reader, &mut writer, size).await?;
        drop(writer);
        part.publish(dst, self)?;
        Ok(n)
    }

    async fn local_directory(&self, src: &Path, dst: &Path) -> std::io::Result<u64> {
        let src = tokio::fs::canonicalize(src).await?;
        let parent = dst
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        tokio::fs::create_dir_all(parent).await?;
        let parent = tokio::fs::canonicalize(parent).await?;
        let name = dst
            .file_name()
            .ok_or_else(|| std::io::Error::other("Invalid directory upload destination"))?;
        let target = parent.join(name);
        if parent.starts_with(&src) || target == src {
            return Err(std::io::Error::other(
                "Cannot upload a directory into itself",
            ));
        }
        // Preserve merge semantics for existing directories. New directories
        // (and each file merged into an existing directory) publish by rename.
        let staged = match tokio::fs::symlink_metadata(&target).await {
            Ok(m) if m.is_dir() && !m.is_symlink() => None,
            Ok(_) => {
                return Err(std::io::Error::other(
                    "Upload destination is not a regular directory",
                ))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let path = parent.join(format!(".flint-transfer-{}.part", Uuid::new_v4()));
                fs::create_dir(&path)?;
                Some(LocalTreePart(path))
            }
            Err(e) => return Err(e),
        };
        let dst = staged
            .as_ref()
            .map_or_else(|| target.clone(), |part| part.0.clone());
        let mut stack = vec![(src, dst)];
        let mut count = 0;
        while let Some((from, to)) = stack.pop() {
            self.check()?;
            let mut entries = tokio::fs::read_dir(from).await?;
            while let Some(entry) = entries.next_entry().await? {
                self.check()?;
                let target = to.join(entry.file_name());
                let ty = entry.file_type().await?;
                if ty.is_dir() {
                    if tokio::fs::symlink_metadata(&target)
                        .await
                        .is_ok_and(|m| m.is_symlink())
                    {
                        return Err(std::io::Error::other(
                            "Refusing to merge a directory through a symlink",
                        ));
                    }
                    tokio::fs::create_dir_all(&target).await?;
                    stack.push((entry.path(), target));
                } else if ty.is_file() {
                    count += self.local_file(&entry.path(), &target).await?;
                } else {
                    return Err(std::io::Error::other(
                        "Directory upload requires regular files and directories",
                    ));
                }
            }
        }
        if let Some(part) = staged {
            let _guard = self.registry.lock().unwrap_or_else(|p| p.into_inner());
            self.check()?;
            fs::rename(&part.0, target)?;
        }
        Ok(count)
    }

    async fn run(
        &self,
        transport: &ActiveSshTransport,
        local: &Path,
        remote: &str,
    ) -> std::io::Result<Value> {
        self.check()?;
        let dir = self.upload && tokio::fs::metadata(local).await?.is_dir();
        let n = match (transport, self.upload) {
            (ActiveSshTransport::Local, true) if dir => {
                self.local_directory(local, Path::new(remote)).await?
            }
            (ActiveSshTransport::Local, true) => self.local_file(local, Path::new(remote)).await?,
            (ActiveSshTransport::Local, false) => self.local_file(Path::new(remote), local).await?,
            (_, true) if dir => {
                return Err(std::io::Error::other(
                    "Directory upload over standalone SSH requires an SFTP transport",
                ))
            }
            (_, true) => {
                if !tokio::fs::metadata(local).await?.is_file() {
                    return Err(std::io::Error::other("Upload source is not a regular file"));
                }
                let mut file = tokio::fs::File::open(local).await?;
                let size = file.metadata().await?.len();
                let cmd = transport_command(transport, &upload_script(remote, size))?;
                self.pipe(cmd, TransferPipe::Upload(&mut file), size)
                    .await?
            }
            (_, false) => {
                let cmd =
                    transport_command(transport, &format!("cat -- {}", shell_quote_posix(remote)))?;
                self.download_command(cmd, local).await?
            }
        };
        self.progress(n, n);
        Ok(if self.upload {
            json!({ "wasDirectory": dir })
        } else {
            Value::Null
        })
    }
}

fn upload_script(remote: &str, size: u64) -> String {
    // EOF alone is not success: killing ssh may deliver a normal EOF to the
    // target shell. Only publish a complete file, in the destination directory.
    let target = shell_quote_posix(remote);
    format!(
        r#"set -eu
target={target}
test ! -d "$target"
tmp=$(mktemp "$(dirname -- "$target")/.flint-transfer.XXXXXXXX")
trap 'rm -f -- "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
cat > "$tmp"
test "$(wc -c < "$tmp")" -eq {size}
mv -f -- "$tmp" "$target""#
    )
}

// Process-Wide Live Relay Bridge Registry (for cross-module target discovery)
// ============================================================================

static LIVE_RELAY_BRIDGE: OnceLock<StdRwLock<Option<Weak<DaemonRelayBridge>>>> = OnceLock::new();

fn live_relay_slot() -> &'static StdRwLock<Option<Weak<DaemonRelayBridge>>> {
    LIVE_RELAY_BRIDGE.get_or_init(|| StdRwLock::new(None))
}

/// Returns the currently active daemon [`DaemonRelayBridge`] if started,
/// allowing sibling command packs (such as `dispatch_list_targets` in
/// `flint_native.rs`) to query live account devices without coupling `lib.rs`.
pub(crate) fn live_relay_bridge() -> Option<Arc<DaemonRelayBridge>> {
    live_relay_slot()
        .read()
        .unwrap_or_else(|p| p.into_inner())
        .as_ref()
        .and_then(Weak::upgrade)
}

// ============================================================================
// RemoteSparkVoiceStore
// ============================================================================

/// Thread-safe, zero-Tauri backing store for Remote SSH, Remote Connect / Account
/// Devices, Outbound Dispatch, Voice Input, Sparks 2.0 Runtime, Desktop Cards,
/// Computer Use / Slipwing, Fingerprint Browser, and Peer Host commands.
pub struct RemoteSparkVoiceStore {
    base_dir: PathBuf,
    spark_db: SparkDbManager,
    device_identity_file: PathBuf,
    config_store: Arc<ConfigStore>,
    ssh_config_override: Option<PathBuf>,

    // SSH & Remote FS state
    ssh_saved: Mutex<PersistedSshConnections>,
    ssh_active: Mutex<HashMap<String, ActiveSshConnection>>,
    ssh_forwards: Mutex<HashMap<String, LiveForward>>,
    remote_workspaces: Mutex<PersistedRemoteWorkspaces>,
    transfers: std::sync::Mutex<TransferSet>,

    // Remote Connect & Account Devices state
    remote_preferences: RemoteConnectPreferences,
    session_subscriptions: Mutex<BoundedLruMap<String, SessionSubscriptionRecord>>,

    // Dispatch state
    dispatch_jobs: Mutex<Vec<OutboundDispatchRecord>>,
    dispatch_submit_locks: [Mutex<()>; 32],
    dispatch_io_lock: Mutex<()>,

    // Voice Input real runtime (local sherpa-onnx + cloud STT + Gemini)
    voice_runtime: Arc<DaemonVoiceInputRuntime>,

    // Spark Runtime state
    spark_locks: std::sync::Mutex<HashMap<String, Weak<Mutex<()>>>>,
    spark_reviews: Mutex<BoundedLruMap<String, ReviewedSparkBundle>>,
    spark_ai_cancelled: Mutex<BoundedLruSet<String>>,
    spark_agents: spark_agent::AgentRuntime,
    spark_pip: Mutex<Option<SparkPipState>>,

    // Desktop Cards state
    desktop_cards: Mutex<PersistedDesktopCards>,

    // Managed Fingerprint Browser & Slipwing Runtimes
    fp_runtime: Arc<DaemonFingerprintBrowserRuntime>,
    slipwing_runtime: Arc<DaemonSlipwingRuntime>,

    // Peer Host state
    peer_bridge_ready: AtomicBool,
    peer_controller_active: AtomicBool,
    peer_controllers: Mutex<HashSet<String>>,
    peer_pending_invokes:
        Mutex<BoundedLruMap<String, (Instant, oneshot::Sender<PeerHostInvokeResult>)>>,

    // Live Spark Runtime (AI streaming + Bun/Node Worker Pool), Flint Bus, & Cross-Device Relay Bridge
    events: std::sync::RwLock<Option<DaemonEventBus>>,
    spark_runtime: Arc<DaemonSparkRuntimeBridge>,
    spark_bus: Arc<SparkBusRuntime>,
    relay_bridge: Arc<DaemonRelayBridge>,
    weixin_bridge: OnceLock<Arc<crate::weixin_bridge::DaemonWeixinBridge>>,
}

impl Drop for RemoteSparkVoiceStore {
    fn drop(&mut self) {
        self.spark_bus.shutdown();
        self.fp_runtime.stop_all();
    }
}

impl RemoteSparkVoiceStore {
    /// Creates a store rooted at `base_dir`, sharing `config_store` with the daemon.
    pub fn new(base_dir: PathBuf, config_store: Arc<ConfigStore>) -> Self {
        let user_data_dir = base_dir.join("data");
        let sparks_dir = base_dir.join("sparks");
        let slipwing_dir = user_data_dir.join("slipwing");
        let device_identity_file = base_dir.join("device_identity.json");
        Self::new_with_paths(
            base_dir,
            user_data_dir,
            sparks_dir,
            slipwing_dir,
            device_identity_file,
            config_store,
            false,
        )
    }

    /// Creates a store aligned with Tauri Flint's canonical [`crate::config::FlintStorageRoots`].
    pub fn with_roots(
        roots: crate::config::FlintStorageRoots,
        config_store: Arc<ConfigStore>,
    ) -> Self {
        let sparks_dir = roots.sparks_dir();
        let slipwing_dir = roots.user_data_dir.join("slipwing");
        let device_identity_file = roots.product_home_dir.join("device_identity.json");
        Self::new_with_paths(
            roots.user_root,
            roots.user_data_dir,
            sparks_dir,
            slipwing_dir,
            device_identity_file,
            config_store,
            cfg!(not(test)),
        )
    }

    fn new_with_paths(
        base_dir: PathBuf,
        user_data_dir: PathBuf,
        sparks_dir: PathBuf,
        slipwing_dir: PathBuf,
        device_identity_file: PathBuf,
        config_store: Arc<ConfigStore>,
        relay_auto_restore: bool,
    ) -> Self {
        let ssh_saved: PersistedSshConnections =
            load_json_or_default(&base_dir.join("ssh_connections.json"));
        let remote_workspaces: PersistedRemoteWorkspaces =
            load_json_or_default(&base_dir.join("remote_workspaces.json"));
        let remote_preferences: RemoteConnectPreferences =
            load_json_or_default(&base_dir.join("remote_connect_state.json"));
        let dispatch_jobs: Vec<OutboundDispatchRecord> =
            load_json_or_default(&base_dir.join("dispatch_jobs.json"));
        let desktop_cards: PersistedDesktopCards =
            load_json_or_default(&base_dir.join("desktop_cards.json"));
        let fp_runtime = Arc::new(DaemonFingerprintBrowserRuntime::new(
            user_data_dir.clone(),
            Arc::clone(&config_store),
        ));
        let voice_runtime = Arc::new(DaemonVoiceInputRuntime::new(
            user_data_dir,
            Some(base_dir.join("voice")),
            Arc::clone(&config_store),
        ));
        let slipwing_runtime = Arc::new(DaemonSlipwingRuntime::new(
            slipwing_dir,
            Arc::clone(&config_store),
            Arc::clone(&fp_runtime),
        ));
        let spark_runtime = Arc::new(DaemonSparkRuntimeBridge::new(
            sparks_dir.clone(),
            Arc::clone(&config_store),
        ));
        let spark_bus = Arc::new(SparkBusRuntime::new(
            sparks_dir.clone(),
            Arc::clone(&spark_runtime),
        ));
        let relay_bridge = Arc::new(DaemonRelayBridge::new(
            Arc::clone(&config_store),
            relay_auto_restore,
        ));

        Self {
            base_dir,
            spark_db: SparkDbManager::new(sparks_dir),
            device_identity_file,
            config_store,
            ssh_config_override: None,
            ssh_saved: Mutex::new(ssh_saved),
            ssh_active: Mutex::new(HashMap::new()),
            ssh_forwards: Mutex::new(HashMap::new()),
            remote_workspaces: Mutex::new(remote_workspaces),
            transfers: std::sync::Mutex::new(TransferSet::default()),
            remote_preferences,
            session_subscriptions: Mutex::new(BoundedLruMap::new(MAX_SESSION_SUBSCRIPTIONS)),
            dispatch_jobs: Mutex::new(dispatch_jobs),
            dispatch_submit_locks: std::array::from_fn(|_| Mutex::new(())),
            dispatch_io_lock: Mutex::new(()),
            voice_runtime,
            spark_locks: std::sync::Mutex::new(HashMap::new()),
            spark_reviews: Mutex::new(BoundedLruMap::new(MAX_SPARK_REVIEWS)),
            spark_ai_cancelled: Mutex::new(BoundedLruSet::new(MAX_SPARK_AI_CANCELLED)),
            spark_agents: spark_agent::AgentRuntime::new(),
            spark_pip: Mutex::new(None),
            desktop_cards: Mutex::new(desktop_cards),
            fp_runtime,
            slipwing_runtime,
            peer_bridge_ready: AtomicBool::new(false),
            peer_controller_active: AtomicBool::new(false),
            peer_controllers: Mutex::new(HashSet::new()),
            peer_pending_invokes: Mutex::new(BoundedLruMap::new(MAX_PEER_PENDING_INVOKES)),
            events: std::sync::RwLock::new(None),
            spark_runtime,
            spark_bus,
            relay_bridge,
            weixin_bridge: OnceLock::new(),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_offline_slipwing_fixture(mut self, dir: &Path) -> Self {
        let slipwing_runtime = DaemonSlipwingRuntime::new(
            self.slipwing_runtime.data_dir().to_path_buf(),
            Arc::clone(&self.config_store),
            Arc::clone(&self.fp_runtime),
        )
        .with_offline_test_fixture(dir);
        self.slipwing_runtime = Arc::new(slipwing_runtime);
        self
    }

    /// Creates a store resolved from `FLINT_DATA_DIR` / OS defaults.
    pub fn from_env(config_store: Arc<ConfigStore>) -> Self {
        Self::with_roots(crate::config::FlintStorageRoots::from_env(), config_store)
    }

    /// Attaches live `ExtensionsStore` (for ephemeral stdio MCP server lifecycle)
    /// and `DaemonAcpBridge` (for sharing Slipwing with ACP sessions).
    pub fn attach_slipwing_runtime_handles(
        &self,
        extensions_store: Arc<ExtensionsStore>,
        acp_bridge: Arc<DaemonAcpBridge>,
    ) {
        self.slipwing_runtime
            .attach_runtime_handles(extensions_store, acp_bridge);
    }

    pub fn attach_weixin_bridge(&self, bridge: Arc<crate::weixin_bridge::DaemonWeixinBridge>) {
        let _ = self.weixin_bridge.set(bridge);
    }

    /// Attaches live `FlintNativeStore` (Flint Items) and `WorkspaceStore`
    /// to power fail-closed Flint Bus calls (`bus.items.*`, `bus.workspace.*`).
    pub fn attach_bus_stores(
        &self,
        flint_native: Arc<FlintNativeStore>,
        workspace_store: Arc<WorkspaceStore>,
    ) {
        self.spark_bus.attach_stores(flint_native, workspace_store);
    }

    /// Attaches the live [`DaemonEventBus`] and starts background Relay,
    /// Spark, Flint Bus scheduler, and Slipwing runtime hooks. Intended for `DaemonRouter::on_startup` in `lib.rs`.
    pub fn start_with_events(&self, events: DaemonEventBus) {
        {
            let mut guard = self.events.write().unwrap_or_else(|p| p.into_inner());
            *guard = Some(events.clone());
        }
        self.spark_runtime.attach_event_bus(events.clone());
        self.spark_bus.start(events.clone());
        self.relay_bridge.start_with_events(events.clone());
        {
            let mut slot = live_relay_slot().write().unwrap_or_else(|p| p.into_inner());
            *slot = Some(Arc::downgrade(&self.relay_bridge));
        }
        #[cfg(not(test))]
        {
            self.fp_runtime.start_reaper();
            let slipwing = Arc::clone(&self.slipwing_runtime);
            tokio::spawn(async move {
                if let Err(err) = slipwing.sync_runtime(false, &events).await {
                    log::warn!("Failed to initialize managed Slipwing MCP runtime: {err}");
                }
            });
        }
    }

    // Forward starts, replacements and disconnects use the same lock order.
    async fn publish_ssh_connection(&self, id: String, connection: ActiveSshConnection) {
        let mut forwards = self.ssh_forwards.lock().await;
        Self::retire_forwards(&mut forwards, Some(&id)).await;
        self.ssh_active.lock().await.insert(id, connection);
    }

    async fn stop_forwards(&self, connection: Option<&str>) {
        let mut forwards = self.ssh_forwards.lock().await;
        let mut active = self.ssh_active.lock().await;
        if let Some(id) = connection {
            active.remove(id);
        } else {
            active.clear();
        }
        drop(active);
        Self::retire_forwards(&mut forwards, connection).await;
    }

    async fn retire_forwards(
        forwards: &mut HashMap<String, LiveForward>,
        connection: Option<&str>,
    ) {
        let ids: Vec<_> = forwards
            .iter()
            .filter(|(_, f)| connection.is_none_or(|id| id == f.connection_id))
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            if let Some(live) = forwards.remove(&id) {
                live.stop().await;
            }
        }
    }

    /// Cleanly terminates Relay connections/subscriptions, Spark AI streams,
    /// Spark JS Worker child processes, active voice downloads, and running
    /// fingerprint browsers. Intended for `DaemonRouter::on_shutdown` in `lib.rs`.
    pub async fn shutdown(&self) {
        self.stop_forwards(None).await;
        self.spark_agents.cancel_all().await;
        {
            let mut slot = live_relay_slot().write().unwrap_or_else(|p| p.into_inner());
            if slot
                .as_ref()
                .is_some_and(|weak| Weak::ptr_eq(weak, &Arc::downgrade(&self.relay_bridge)))
            {
                *slot = None;
            }
        }
        {
            let mut transfers = self.transfers.lock().unwrap_or_else(|p| p.into_inner());
            transfers.closed = true;
            for (stop, _) in transfers.active.values() {
                stop.cancel();
            }
        }
        self.voice_runtime.shutdown().await;
        self.relay_bridge.shutdown().await;
        let events = self
            .events
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
            .unwrap_or_else(|| DaemonEventBus::new(16));
        self.spark_bus.shutdown();
        self.spark_runtime.shutdown_all(&events).await;
        self.fp_runtime.stop_all();
    }

    /// Accessor for the managed fingerprint Chromium runtime.
    pub fn fingerprint_browser_runtime(&self) -> &Arc<DaemonFingerprintBrowserRuntime> {
        &self.fp_runtime
    }

    /// Accessor for the managed bundled Slipwing runtime.
    pub fn slipwing_runtime(&self) -> &Arc<DaemonSlipwingRuntime> {
        &self.slipwing_runtime
    }

    async fn resync_slipwing_best_effort(&self, events: &DaemonEventBus) {
        if let Err(err) = self.slipwing_runtime.sync_runtime(true, events).await {
            log::warn!("Failed to resync Slipwing runtime after fingerprint browser change: {err}");
        }
    }

    /// Accessor for the live Spark AI streaming & Node/Bun worker pool bridge.
    pub fn spark_runtime_bridge(&self) -> &Arc<DaemonSparkRuntimeBridge> {
        &self.spark_runtime
    }

    /// Accessor for the live cross-device Relay bridge.
    pub fn relay_bridge(&self) -> &Arc<DaemonRelayBridge> {
        &self.relay_bridge
    }

    pub fn base_dir(&self) -> &Path {
        &self.base_dir
    }

    #[cfg(test)]
    fn with_ssh_config_path(mut self, path: PathBuf) -> Self {
        self.ssh_config_override = Some(path);
        self
    }

    fn ssh_connections_path(&self) -> PathBuf {
        self.base_dir.join("ssh_connections.json")
    }

    fn remote_workspaces_path(&self) -> PathBuf {
        self.base_dir.join("remote_workspaces.json")
    }

    fn device_identity_path(&self) -> PathBuf {
        self.device_identity_file.clone()
    }

    fn account_devices_path(&self) -> PathBuf {
        self.base_dir.join("account_devices.json")
    }

    fn dispatch_jobs_path(&self) -> PathBuf {
        self.base_dir.join("dispatch_jobs.json")
    }

    fn dispatch_events_path(&self, job_id: &str) -> PathBuf {
        self.base_dir
            .join("dispatch_events")
            .join(format!("{}.json", sanitize_path_component(job_id)))
    }

    fn dispatch_transcript_path(&self, job_id: &str) -> PathBuf {
        self.base_dir
            .join("dispatch_transcripts")
            .join(format!("{}.json", sanitize_path_component(job_id)))
    }

    fn voice_vocab_path(&self) -> PathBuf {
        self.base_dir.join("voice_vocab.json")
    }

    fn voice_root_dir(&self) -> PathBuf {
        self.base_dir.join("voice")
    }

    fn sparks_root_dir(&self) -> PathBuf {
        self.spark_db.root().to_path_buf()
    }

    async fn lock_spark(&self, spark_id: &str) -> tokio::sync::OwnedMutexGuard<()> {
        // Legacy ids that alias the same directory must also share a gate.
        #[cfg(windows)]
        let key = spark_id.trim_end_matches([' ', '.']).to_ascii_lowercase();
        #[cfg(target_os = "macos")]
        let key = spark_id.to_ascii_lowercase();
        #[cfg(any(windows, target_os = "macos"))]
        let spark_id = key.as_str();

        let lock = {
            let mut locks = self.spark_locks.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(lock) = locks.get(spark_id).and_then(Weak::upgrade) {
                lock
            } else {
                // Waiters and owned guards keep their gate alive, even during
                // deletion/recreation of an id. Discard only unused entries.
                locks.retain(|_, lock| lock.strong_count() != 0);
                let lock = Arc::new(Mutex::new(()));
                locks.insert(spark_id.to_owned(), Arc::downgrade(&lock));
                lock
            }
        };
        lock.lock_owned().await
    }

    fn spark_dir(&self, spark_id: &str) -> Result<PathBuf, String> {
        if !validate_spark_id(spark_id) {
            return Err(format!("Invalid spark id: '{spark_id}'"));
        }
        Ok(self.sparks_root_dir().join(spark_id))
    }

    fn desktop_cards_path(&self) -> PathBuf {
        self.base_dir.join("desktop_cards.json")
    }

    fn ensure_device_info(&self) -> DeviceInfo {
        let path = self.device_identity_path();
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Ok(info) = serde_json::from_str::<DeviceInfo>(&raw) {
                if !info.device_id.trim().is_empty() {
                    return info;
                }
            }
        }
        let device_id = format!("dev-{}", Uuid::new_v4().simple());
        let hash = sha256_hex(device_id.as_bytes());
        let mac = format!(
            "02:{}:{}:{}:{}:{}",
            &hash[0..2],
            &hash[2..4],
            &hash[4..6],
            &hash[6..8],
            &hash[8..10]
        );
        let info = DeviceInfo {
            device_id,
            device_name: host_machine_name(),
            mac_address: mac,
            device_alias: None,
            device_model: Some(format!(
                "{}-{}",
                std::env::consts::OS,
                std::env::consts::ARCH
            )),
            device_os: Some(std::env::consts::OS.to_string()),
            device_os_version: None,
            device_kind: Some("desktop".to_string()),
            device_client_version: Some(env!("CARGO_PKG_VERSION").to_string()),
            client_version: Some(env!("CARGO_PKG_VERSION").to_string()),
            device_client_protocol: Some(1),
            client_protocol: Some(1),
            compatible: Some(true),
        };
        let _ = save_json_struct(&path, &info);
        info
    }

    fn load_account_devices(&self) -> Vec<AccountDeviceInfo> {
        let path = self.account_devices_path();
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Ok(mut list) = serde_json::from_str::<Vec<AccountDeviceInfo>>(&raw) {
                // The offline directory preserves names and aliases, not presence.
                for device in &mut list {
                    device.online = false;
                }
                return list;
            }
        }
        let self_dev = self.ensure_device_info();
        let initial = vec![AccountDeviceInfo {
            device_id: self_dev.device_id,
            device_name: self_dev.device_name,
            online: false,
            last_seen_at: None,
            device_alias: self_dev.device_alias,
            device_model: self_dev.device_model,
            device_os: self_dev.device_os,
            device_os_version: self_dev.device_os_version,
            device_kind: self_dev.device_kind,
            device_client_version: self_dev.device_client_version,
            client_version: self_dev.client_version,
            device_client_protocol: self_dev.device_client_protocol,
            client_protocol: self_dev.client_protocol,
            compatible: self_dev.compatible,
        }];
        let _ = save_json_struct(&path, &initial);
        initial
    }

    async fn persist_dispatch_jobs(&self) -> Result<(), String> {
        let _io_guard = self.dispatch_io_lock.lock().await;
        let snapshot = self.dispatch_jobs.lock().await.clone();
        let path = self.dispatch_jobs_path();
        tokio::task::spawn_blocking(move || save_json_struct(&path, &snapshot))
            .await
            .map_err(|err| format!("Failed to join dispatch jobs write task: {err}"))?
    }

    async fn load_dispatch_events_async(&self, job_id: &str) -> DispatchJobEventLog {
        let path = self.dispatch_events_path(job_id);
        tokio::task::spawn_blocking(move || load_json_or_default(&path))
            .await
            .unwrap_or_default()
    }

    async fn save_dispatch_events_async(
        &self,
        job_id: &str,
        log: DispatchJobEventLog,
    ) -> Result<(), String> {
        let _io_guard = self.dispatch_io_lock.lock().await;
        let path = self.dispatch_events_path(job_id);
        tokio::task::spawn_blocking(move || save_json_struct(&path, &log))
            .await
            .map_err(|err| format!("Failed to join dispatch events write task: {err}"))?
    }

    async fn prune_peer_pending_invokes(&self) {
        let ttl = Duration::from_secs(PEER_PENDING_INVOKE_TTL_SECS);
        let mut guard = self.peer_pending_invokes.lock().await;
        guard.retain(|_, (created_at, tx)| !tx.is_closed() && created_at.elapsed() <= ttl);
    }

    #[cfg(test)]
    async fn insert_peer_pending_invoke_for_test(
        &self,
        id: String,
        created_at: Instant,
        tx: oneshot::Sender<PeerHostInvokeResult>,
    ) {
        self.prune_peer_pending_invokes().await;
        self.peer_pending_invokes
            .lock()
            .await
            .insert(id, (created_at, tx));
    }

    fn load_voice_vocab(&self) -> VoiceVocabularySnapshot {
        let primary = self.voice_vocab_path();
        let fallback = self.voice_root_dir().join("vocabulary.json");
        let path = if primary.is_file() { primary } else { fallback };
        let terms = fs::read_to_string(path)
            .ok()
            .and_then(|raw| serde_json::from_str::<PersistedVoiceVocab>(&raw).ok())
            .map(|p| p.terms)
            .unwrap_or_default();
        VoiceVocabularySnapshot {
            terms,
            max_terms: VOICE_MAX_TERMS,
        }
    }

    fn save_voice_vocab(&self, terms: &[VoiceVocabularyEntry]) -> Result<(), String> {
        let payload = PersistedVoiceVocab {
            version: 1,
            terms: terms.to_vec(),
        };
        save_json_struct(&self.voice_vocab_path(), &payload)
    }

    fn load_spark_record(&self, spark_id: &str) -> Result<SparkRecord, String> {
        // The Electron protocol may fall back to this RPC. Its alternate
        // record/source paths must enforce the same root as direct asset reads.
        let dir = snapshot_spark_root(&self.sparks_root_dir(), spark_id)?;
        let read = |rel: &str| -> Result<Option<String>, String> {
            let (path, meta) = snapshot_entry(&dir, rel)?;
            match meta {
                None => Ok(None),
                Some(m) if m.is_file() => fs::read_to_string(&path)
                    .map(Some)
                    .map_err(|e| format!("Cannot read Spark '{spark_id}' file '{rel}': {e}")),
                Some(_) => Err(format!("Expected a regular Spark file: '{rel}'")),
            }
        };
        let mut record: SparkRecord = match (read("spark.json")?, read("meta.json")?) {
            (Some(spark_raw), Some(meta_raw)) => {
                let spark_rec: SparkRecord = serde_json::from_str(&spark_raw)
                    .map_err(|err| format!("Failed to parse spark '{spark_id}': {err}"))?;
                match serde_json::from_str::<SparkRecord>(&meta_raw) {
                    Ok(meta_rec)
                        if meta_rec.id == spark_id && meta_rec.version > spark_rec.version =>
                    {
                        meta_rec
                    }
                    _ => spark_rec,
                }
            }
            (Some(raw), None) | (None, Some(raw)) => serde_json::from_str(&raw)
                .map_err(|err| format!("Failed to parse spark '{spark_id}': {err}"))?,
            (None, None) => return Err(format!("Spark '{spark_id}' not found")),
        };
        if record.id != spark_id {
            return Err(format!(
                "Spark '{spark_id}' has inconsistent record identity"
            ));
        }
        for (target, rel) in [
            (&mut record.source.html, "source/index.html"),
            (&mut record.source.ui_js, "source/ui.js"),
            (&mut record.source.worker_js, "source/worker.js"),
        ] {
            if target.is_empty() {
                if let Some(text) = read(rel)? {
                    *target = text;
                }
            }
        }
        if record.source.css.is_empty() {
            if let Some(text) = read("source/style.css")?.filter(|s| !s.is_empty()) {
                record.source.css = text;
            } else if let Some(text) = read("source/styles.css")?.filter(|s| !s.is_empty()) {
                record.source.css = text;
            }
        }
        if record.compiled_html.is_empty() {
            record.compiled_html = match read("compiled.html")? {
                Some(html) => html,
                None => record.compile_for_install(&dir)?,
            };
        }
        Ok(record)
    }

    fn save_spark_record(&self, record: &SparkRecord) -> Result<(), String> {
        let dir = self.spark_dir(&record.id)?;
        let source_dir = dir.join("source");
        fs::create_dir_all(&source_dir).map_err(|err| {
            format!(
                "Failed to create spark directory '{}': {err}",
                dir.display()
            )
        })?;
        fs::write(source_dir.join("index.html"), &record.source.html)
            .map_err(|err| format!("Failed to write spark index.html: {err}"))?;
        fs::write(source_dir.join("style.css"), &record.source.css)
            .map_err(|err| format!("Failed to write spark style.css: {err}"))?;
        fs::write(source_dir.join("styles.css"), &record.source.css)
            .map_err(|err| format!("Failed to write spark styles.css: {err}"))?;
        fs::write(source_dir.join("ui.js"), &record.source.ui_js)
            .map_err(|err| format!("Failed to write spark ui.js: {err}"))?;
        fs::write(source_dir.join("worker.js"), &record.source.worker_js)
            .map_err(|err| format!("Failed to write spark worker.js: {err}"))?;
        if !record.compiled_html.is_empty() {
            fs::write(dir.join("compiled.html"), &record.compiled_html)
                .map_err(|err| format!("Failed to write spark compiled.html: {err}"))?;
        }
        save_json_struct(&dir.join("spark.json"), record)?;
        save_json_struct(&dir.join("meta.json"), &record.to_meta_value())?;

        // Keep an M13 Sparks 2.0 manifest.json synchronized alongside spark.json.
        let manifest_path = dir.join("manifest.json");
        if !manifest_path.is_file() || !record.market_strict() {
            let manifest = SparkManifest {
                format_version: 1,
                kind: "spark".to_string(),
                id: record.id.clone(),
                name: record.name.clone(),
                version: format!("{}.0.0", record.version),
                description: if record.description.is_empty() {
                    None
                } else {
                    Some(record.description.clone())
                },
                icon: Some(record.icon.clone()),
                entry: "source/index.html".to_string(),
                permissions: extract_declared_spark_permissions(&record.permissions),
                metadata: BTreeMap::new(),
                source_revision: record.runtime.as_ref().map(|r| r.source_revision.clone()),
            };
            save_json_struct(&manifest_path, &manifest)?;
        }

        let versions_dir = dir.join("versions");
        fs::create_dir_all(&versions_dir)
            .map_err(|err| format!("Failed to create versions dir: {err}"))?;
        save_json_struct(
            &versions_dir.join(format!("{}.json", record.version)),
            record,
        )?;
        Ok(())
    }

    fn spark_declared_permissions(
        &self,
        spark_id: &str,
    ) -> Result<HashSet<SparkPermission>, String> {
        let dir = self.spark_dir(spark_id)?;
        let manifest_path = dir.join("manifest.json");
        if manifest_path.is_file() {
            let raw = fs::read_to_string(&manifest_path)
                .map_err(|err| format!("Failed to read spark manifest for '{spark_id}': {err}"))?;
            let manifest: SparkManifest = serde_json::from_str(&raw)
                .map_err(|err| format!("Invalid spark manifest for '{spark_id}': {err}"))?;
            return Ok(manifest.permissions.into_iter().collect());
        }
        let record = self.load_spark_record(spark_id)?;
        Ok(extract_declared_spark_permissions(&record.permissions)
            .into_iter()
            .collect())
    }

    fn parse_spark_permissions(val: &Value) -> SparkPermissions {
        if let Ok(perms) = serde_json::from_value::<SparkPermissions>(val.clone()) {
            return perms;
        }
        let mut perms = SparkPermissions::default();
        if let Some(obj) = val.as_object() {
            if let Some(v) = obj.get("fs") {
                perms.fs = serde_json::from_value(v.clone()).ok();
            }
            if let Some(v) = obj.get("shell") {
                perms.shell = serde_json::from_value(v.clone()).ok();
            }
            if let Some(v) = obj.get("net") {
                perms.net = serde_json::from_value(v.clone()).ok();
            }
            if let Some(v) = obj.get("node") {
                perms.node = serde_json::from_value(v.clone()).ok();
            }
            if let Some(v) = obj.get("ai") {
                perms.ai = serde_json::from_value(v.clone()).ok();
            }
            if let Some(v) = obj.get("agent") {
                perms.agent = serde_json::from_value(v.clone()).ok();
            }
            if let Some(v) = obj.get("notifications") {
                perms.notifications = serde_json::from_value(v.clone()).ok();
            }
            if let Some(v) = obj.get("host") {
                perms.host = serde_json::from_value(v.clone()).ok();
            }
        }
        perms
    }

    fn parse_npm_dependencies(values: &[Value]) -> Vec<NpmDep> {
        values
            .iter()
            .filter_map(|v| serde_json::from_value::<NpmDep>(v.clone()).ok())
            .collect()
    }

    fn build_spark_worker_context(
        &self,
        record: &SparkRecord,
        workspace_path: Option<String>,
    ) -> Result<SparkWorkerCallContext, String> {
        let spark_dir = self.spark_dir(&record.id)?;
        let permissions = Self::parse_spark_permissions(&record.permissions);
        let npm_dependencies = Self::parse_npm_dependencies(&record.source.npm_dependencies);
        let rt = record.runtime.as_ref();
        Ok(SparkWorkerCallContext {
            spark_id: record.id.clone(),
            name: record.name.clone(),
            version: record.version,
            updated_at: record.updated_at,
            spark_dir,
            permissions,
            npm_dependencies,
            source_revision: rt
                .map(|r| r.source_revision.clone())
                .unwrap_or_else(|| format!("rev-{}", record.version)),
            content_hash: rt
                .map(|r| r.content_hash.clone())
                .unwrap_or_else(|| compute_spark_content_hash(&record.source)),
            deps_revision: rt
                .map(|r| r.deps_revision.clone())
                .unwrap_or_else(|| format!("deps-{}", record.version)),
            deps_dirty: rt.is_some_and(|r| r.deps_dirty),
            worker_restart_required: rt.is_some_and(|r| r.worker_restart_required),
            ui_recompile_required: rt.is_some_and(|r| r.ui_recompile_required),
            market_strict: record
                .runtime_profile
                .as_deref()
                .is_some_and(|p| p.eq_ignore_ascii_case("market_strict")),
            workspace_path,
            // The manifest already resolves read and write scopes separately.
            granted_paths: Vec::new(),
        })
    }
}

fn extract_declared_spark_permissions(perms: &Value) -> Vec<SparkPermission> {
    let mut out = Vec::new();
    if let Some(arr) = perms.as_array() {
        for item in arr {
            if let Ok(p) = serde_json::from_value::<SparkPermission>(item.clone()) {
                if !out.contains(&p) {
                    out.push(p);
                }
            }
        }
        return out;
    }
    if let Some(obj) = perms.as_object() {
        let has_fs = obj
            .get("fs")
            .and_then(Value::as_object)
            .is_some_and(|fs_obj| {
                fs_obj
                    .get("read")
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty())
                    || fs_obj
                        .get("write")
                        .and_then(Value::as_array)
                        .is_some_and(|a| !a.is_empty())
            });
        if has_fs {
            out.push(SparkPermission::Fs);
        }
        if obj
            .get("shell")
            .and_then(|v| v.get("allow"))
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty())
        {
            out.push(SparkPermission::Shell);
        }
        if obj
            .get("net")
            .and_then(|v| v.get("allow"))
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty())
        {
            out.push(SparkPermission::Net);
        }
        if obj.get("db").and_then(Value::as_bool) == Some(true) {
            out.push(SparkPermission::Db);
        }
        if obj.get("flint.items").and_then(Value::as_bool) == Some(true)
            || obj.get("flint_items").and_then(Value::as_bool) == Some(true)
        {
            out.push(SparkPermission::FlintItems);
        }
        if obj.get("flint.workspace").and_then(Value::as_bool) == Some(true)
            || obj.get("flint_workspace").and_then(Value::as_bool) == Some(true)
        {
            out.push(SparkPermission::FlintWorkspace);
        }
        if obj.get("schedule").and_then(Value::as_bool) == Some(true) {
            out.push(SparkPermission::Schedule);
        }
    }
    out
}

fn flatten_permission_keys(perms: &Value) -> BTreeMap<String, Value> {
    let mut out = BTreeMap::new();
    if let Some(obj) = perms.as_object() {
        for (k, v) in obj {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

// A live SQLite file, its WAL and migration inputs are user data, not source.
fn is_spark_database_path(relative: &Path) -> bool {
    matches!(relative.components().find(|c| *c != Component::CurDir),
    Some(Component::Normal(first)) if {
        let name = first.to_string_lossy().to_ascii_lowercase();
        name.starts_with("spark.db") || name.trim_end_matches([' ', '.']) == "spark_db.json"
    })
}

fn snapshot_entry(root: &Path, rel: &str) -> Result<(PathBuf, Option<fs::Metadata>), String> {
    flint_spark_runtime::snapshots::inspect_snapshot_entry(root, rel).map_err(|e| e.to_string())
}

fn snapshot_directory(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let (path, meta) = snapshot_entry(root, rel)?;
    if !meta.is_some_and(|m| m.is_dir()) {
        return Err(format!("Missing snapshot directory '{}'", path.display()));
    }
    Ok(path)
}

fn snapshot_spark_root(boundary: &Path, spark_id: &str) -> Result<PathBuf, String> {
    if !validate_spark_id(spark_id) {
        return Err(format!("Invalid Spark id: '{spark_id}'"));
    }
    let (root, meta) = flint_spark_runtime::snapshots::inspect_snapshot_path(boundary)
        .map_err(|e| e.to_string())?;
    if !meta.is_some_and(|m| m.is_dir()) {
        return Err(format!("Missing Spark directory '{}'", root.display()));
    }
    snapshot_directory(&root, spark_id)
}

fn read_snapshot_file(root: &Path, rel: &str) -> Result<Vec<u8>, String> {
    let (path, meta) = snapshot_entry(root, rel)?;
    if !meta.is_some_and(|m| m.is_file()) {
        return Err(format!(
            "Expected a regular Spark file: '{}'",
            path.display()
        ));
    }
    fs::read(&path).map_err(|err| format!("Failed to read '{}': {err}", path.display()))
}

// Apply the same policy when descending, exporting, restoring and deleting.
// Old daemon snapshots can contain storage.json or other private files.
fn excluded_snapshot_path(rel: &str) -> bool {
    let internal = rel.split('/').next().unwrap_or_default();
    ["drafts", "versions", "workspaces"]
        .iter()
        .any(|s| internal.eq_ignore_ascii_case(s))
        || is_spark_database_path(Path::new(rel))
        || flint_spark_runtime::types::is_user_data_path(rel)
        || rel
            .match_indices('/')
            .any(|(i, _)| flint_spark_runtime::types::is_user_data_path(&rel[..i]))
}

fn collect_spark_files(root: &Path, omitted: &mut Vec<String>) -> Result<Vec<String>, String> {
    let mut files = Vec::new();
    let mut stack = vec![String::new()];
    while let Some(prefix) = stack.pop() {
        let dir = if prefix.is_empty() {
            let (dir, meta) = flint_spark_runtime::snapshots::inspect_snapshot_path(root)
                .map_err(|e| e.to_string())?;
            if dir != root || !meta.is_some_and(|m| m.is_dir()) {
                return Err(format!("Invalid Spark source root '{}'", root.display()));
            }
            dir
        } else {
            snapshot_directory(root, &prefix)?
        };
        for entry in
            fs::read_dir(&dir).map_err(|err| format!("Cannot list '{}': {err}", dir.display()))?
        {
            let entry = entry.map_err(|err| format!("Cannot list '{}': {err}", dir.display()))?;
            let name = entry.file_name();
            let rel = if prefix.is_empty() {
                name.to_string_lossy().into_owned()
            } else {
                format!("{prefix}/{}", name.to_string_lossy())
            };
            // Never turn a literal Unix backslash or a lossy name into a
            // different live path when applying a snapshot on another host.
            if name.to_str().is_none()
                || !flint_spark_runtime::types::is_safe_spark_relative_path(&rel)
                || excluded_snapshot_path(&rel)
            {
                omitted.push(rel);
                continue;
            }
            let meta = fs::symlink_metadata(entry.path())
                .map_err(|err| format!("Cannot inspect '{rel}': {err}"))?;
            if flint_spark_runtime::snapshots::snapshot_is_link(&meta)
                || !(meta.is_dir() || meta.is_file())
            {
                omitted.push(rel);
            } else if meta.is_dir() {
                stack.push(rel);
            } else {
                files.push(rel);
            }
        }
    }
    files.sort();
    omitted.sort();
    Ok(files)
}

// ============================================================================
// Public Registration Entrypoint
// ============================================================================

/// Registers all 133 Remote SSH, Remote FS, Remote Connect / Account Devices,
/// Outbound Dispatch, Voice Input & Vocabulary, Sparks 2.0 Runtime / Agent / PiP,
/// Desktop Cards, Computer Use / Slipwing, Fingerprint Browser, and Peer Host
/// JSON-RPC commands on `router`.
pub fn register_remote_spark_voice_commands(
    router: &mut DaemonRouter,
    store: Arc<RemoteSparkVoiceStore>,
) {
    register_ssh_and_remote_fs_commands(router, Arc::clone(&store));
    register_remote_connect_and_account_commands(router, Arc::clone(&store));
    register_dispatch_commands(router, Arc::clone(&store));
    register_voice_commands(router, Arc::clone(&store));
    register_spark_commands(router, Arc::clone(&store));
    register_desktop_card_commands(router, Arc::clone(&store));
    register_computer_use_fp_peer_commands(router, store);
}

// ============================================================================
// Section 1: SSH & Remote FS (34 commands)
// ============================================================================

fn extract_ssh_config(params: &Value) -> Result<SshConnectionConfig, String> {
    let req = unwrap_request(params);
    let candidate = req.get("config").unwrap_or(req);
    let config: SshConnectionConfig = serde_json::from_value(candidate.clone())
        .map_err(|err| format!("Invalid SSH connection config: {err}"))?;
    if !config.uses_local_process() {
        validate_ssh_endpoint(
            &config.host,
            &config.username,
            config.port,
            config.proxy_jump.as_deref(),
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(config)
}

fn register_ssh_and_remote_fs_commands(
    router: &mut DaemonRouter,
    store: Arc<RemoteSparkVoiceStore>,
) {
    // 1. ssh_list_saved_connections
    {
        let store = Arc::clone(&store);
        router.register("ssh_list_saved_connections", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let guard = store.ssh_saved.lock().await;
                to_json_value(&guard.connections)
            }
        });
    }

    // 2. ssh_save_connection
    {
        let store = Arc::clone(&store);
        router.register("ssh_save_connection", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let mut config = extract_ssh_config(&params)?;
                if config.id.trim().is_empty() {
                    config.id = format!("ssh-{}", Uuid::new_v4().simple());
                }
                let has_password = matches!(
                    &config.auth,
                    SshAuthMethod::Password { .. }
                );
                if has_password {
                    return Err(
                        "SSH password authentication is not supported by flint-daemon yet. Please use Private Key or SSH Agent authentication."
                            .to_string(),
                    );
                }
                let mut guard = store.ssh_saved.lock().await;
                let existing_last = guard
                    .connections
                    .iter()
                    .find(|c| c.id == config.id)
                    .and_then(|c| c.last_connected);
                let saved = SavedConnection {
                    id: config.id.clone(),
                    name: if config.name.trim().is_empty() {
                        config.host.clone()
                    } else {
                        config.name.clone()
                    },
                    host: config.host.clone(),
                    port: config.port,
                    username: config.username.clone(),
                    auth_type: SavedAuthType::from(&config.auth),
                    default_workspace: config.default_workspace.clone(),
                    last_connected: existing_last,
                    proxy_jump: config.proxy_jump.clone(),
                    proxy_command: config.proxy_command.clone(),
                    container: config.container.clone(),
                    wsl: config.wsl.clone(),
                    options: config.options.clone(),
                };
                if let Some(slot) = guard.connections.iter_mut().find(|c| c.id == config.id) {
                    *slot = saved;
                } else {
                    guard.connections.push(saved);
                }
                save_json_struct(&store.ssh_connections_path(), &*guard)?;
                Ok(Value::Null)
            }
        });
    }

    // 3. ssh_delete_connection
    {
        let store = Arc::clone(&store);
        router.register("ssh_delete_connection", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                {
                    let mut saved = store.ssh_saved.lock().await;
                    saved.connections.retain(|c| c.id != id);
                    saved.stored_password_ids.remove(&id);
                    save_json_struct(&store.ssh_connections_path(), &*saved)?;
                }
                store.stop_forwards(Some(&id)).await;
                Ok(Value::Null)
            }
        });
    }

    // 4. ssh_has_stored_password
    {
        let store = Arc::clone(&store);
        router.register("ssh_has_stored_password", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let guard = store.ssh_saved.lock().await;
                Ok(Value::Bool(guard.stored_password_ids.contains(&id)))
            }
        });
    }

    // 5. ssh_connect
    {
        let store = Arc::clone(&store);
        router.register("ssh_connect", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let mut config = extract_ssh_config(&params)?;
                if config.id.trim().is_empty() {
                    config.id = format!("ssh-{}", Uuid::new_v4().simple());
                }

                let (transport, probe_cmd, fallback_host) = if let Some(wsl) = &config.wsl {
                    (
                        ActiveSshTransport::Wsl {
                            distribution: wsl.distribution.clone(),
                            user: wsl.user.clone(),
                        },
                        "uname -s; hostname; printf '%s\\n' \"$HOME\"".to_string(),
                        wsl.distribution.clone(),
                    )
                } else if let Some(container) = config.container.as_ref().filter(|c| c.local) {
                    (
                        ActiveSshTransport::LocalDocker {
                            docker_path: container.docker_path.clone(),
                            container_name: container.name.clone(),
                            user: container.user.clone(),
                        },
                        "uname -s; hostname; printf '%s\\n' \"$HOME\"".to_string(),
                        container.name.clone(),
                    )
                } else if config.host.eq_ignore_ascii_case("local") {
                    // Only the explicit local adapter uses this process. A
                    // loopback SSH endpoint (even with None auth) is still SSH.
                    let server_info = ServerInfo {
                        os_type: std::env::consts::OS.to_string(),
                        hostname: host_machine_name(),
                        home_dir: user_home_dir()
                            .map(|p| p.to_string_lossy().into_owned())
                            .unwrap_or_else(|| "/".to_string()),
                    };
                    let conn_id = config.id.clone();
                    store
                        .publish_ssh_connection(
                            conn_id.clone(),
                            ActiveSshConnection {
                                config: config.clone(),
                                server_info: server_info.clone(),
                                transport: ActiveSshTransport::Local,
                            },
                        )
                        .await;
                    let mut saved = store.ssh_saved.lock().await;
                    let entry = SavedConnection {
                        id: conn_id.clone(),
                        name: if config.name.trim().is_empty() {
                            config.host.clone()
                        } else {
                            config.name.clone()
                        },
                        host: config.host.clone(),
                        port: config.port,
                        username: config.username.clone(),
                        auth_type: SavedAuthType::from(&config.auth),
                        default_workspace: config.default_workspace.clone(),
                        last_connected: Some(now_secs()),
                        proxy_jump: config.proxy_jump.clone(),
                        proxy_command: config.proxy_command.clone(),
                        container: config.container.clone(),
                        wsl: config.wsl.clone(),
                        options: config.options.clone(),
                    };
                    if let Some(slot) = saved.connections.iter_mut().find(|c| c.id == conn_id) {
                        *slot = entry;
                    } else {
                        saved.connections.push(entry);
                    }
                    let _ = save_json_struct(&store.ssh_connections_path(), &*saved);
                    return to_json_value(SshConnectionResult {
                        success: true,
                        connection_id: Some(conn_id),
                        error: None,
                        server_info: Some(server_info),
                    });
                } else {
                    if config.host.trim().is_empty() {
                        return to_json_value(SshConnectionResult {
                            success: false,
                            connection_id: None,
                            error: Some("SSH host is required".to_string()),
                            server_info: None,
                        });
                    }
                    let identity_file = match &config.auth {
                        SshAuthMethod::PrivateKey { key_path, .. } => Some(key_path.clone()),
                        SshAuthMethod::Agent {
                            fallback_key_path, ..
                        } => fallback_key_path.clone(),
                        _ => None,
                    };
                    (
                        ActiveSshTransport::OpenSsh {
                            host: config.host.clone(),
                            port: config.port,
                            username: config.username.clone(),
                            identity_file,
                            proxy_jump: config.proxy_jump.clone(),
                        },
                        "uname -s; hostname; printf '%s\\n' \"$HOME\"".to_string(),
                        config.host.clone(),
                    )
                };

                match run_active_ssh_command(&transport, &probe_cmd).await {
                    Ok((stdout, stderr, code)) if code == 0 => {
                        let mut lines = stdout.lines();
                        let os_type = lines.next().unwrap_or("linux").trim().to_string();
                        let hostname = lines
                            .next()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or(&fallback_host)
                            .to_string();
                        let home_dir = lines
                            .next()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("/")
                            .to_string();
                        let server_info = ServerInfo {
                            os_type,
                            hostname,
                            home_dir,
                        };
                        let conn_id = config.id.clone();
                        store
                            .publish_ssh_connection(
                                conn_id.clone(),
                                ActiveSshConnection {
                                    config: config.clone(),
                                    server_info: server_info.clone(),
                                    transport,
                                },
                            )
                            .await;
                        let mut saved = store.ssh_saved.lock().await;
                        let entry = SavedConnection {
                            id: conn_id.clone(),
                            name: if config.name.trim().is_empty() {
                                config.host.clone()
                            } else {
                                config.name.clone()
                            },
                            host: config.host.clone(),
                            port: config.port,
                            username: config.username.clone(),
                            auth_type: SavedAuthType::from(&config.auth),
                            default_workspace: config.default_workspace.clone(),
                            last_connected: Some(now_secs()),
                            proxy_jump: config.proxy_jump.clone(),
                            proxy_command: config.proxy_command.clone(),
                            container: config.container.clone(),
                            wsl: config.wsl.clone(),
                            options: config.options.clone(),
                        };
                        if let Some(slot) = saved.connections.iter_mut().find(|c| c.id == conn_id) {
                            *slot = entry;
                        } else {
                            saved.connections.push(entry);
                        }
                        let _ = save_json_struct(&store.ssh_connections_path(), &*saved);
                        let _ = stderr;
                        to_json_value(SshConnectionResult {
                            success: true,
                            connection_id: Some(conn_id),
                            error: None,
                            server_info: Some(server_info),
                        })
                    }
                    Ok((_, stderr, code)) => to_json_value(SshConnectionResult {
                        success: false,
                        connection_id: None,
                        error: Some(if stderr.trim().is_empty() {
                            format!("SSH probe exited with status {code}")
                        } else {
                            stderr.trim().to_string()
                        }),
                        server_info: None,
                    }),
                    Err(err) => to_json_value(SshConnectionResult {
                        success: false,
                        connection_id: None,
                        error: Some(err),
                        server_info: None,
                    }),
                }
            }
        });
    }

    // 6. ssh_test_connection
    {
        router.register("ssh_test_connection", move |params, _events| async move {
            let config = extract_ssh_config(&params)?;
            let mut stages = Vec::new();
            let valid_target = config.uses_local_process() || !config.host.trim().is_empty();
            stages.push(ConnectionTestStage {
                id: "config".to_string(),
                label: "Validate connection configuration".to_string(),
                success: valid_target,
                error: if valid_target {
                    None
                } else {
                    Some("Host is required".to_string())
                },
            });
            if !valid_target {
                return to_json_value(ConnectionTestReport {
                    success: false,
                    stages,
                    server_info: None,
                    resolved_container_access: None,
                });
            }

            if config.host.eq_ignore_ascii_case("local") && !config.uses_local_process() {
                let info = ServerInfo {
                    os_type: std::env::consts::OS.to_string(),
                    hostname: host_machine_name(),
                    home_dir: user_home_dir()
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_else(|| "/".to_string()),
                };
                stages.push(ConnectionTestStage {
                    id: "transport".to_string(),
                    label: "Verify local transport".to_string(),
                    success: true,
                    error: None,
                });
                return to_json_value(ConnectionTestReport {
                    success: true,
                    stages,
                    server_info: Some(info),
                    resolved_container_access: config.container.as_ref().map(|c| c.access.clone()),
                });
            }

            let transport = if let Some(wsl) = &config.wsl {
                ActiveSshTransport::Wsl {
                    distribution: wsl.distribution.clone(),
                    user: wsl.user.clone(),
                }
            } else if let Some(container) = config.container.as_ref().filter(|c| c.local) {
                ActiveSshTransport::LocalDocker {
                    docker_path: container.docker_path.clone(),
                    container_name: container.name.clone(),
                    user: container.user.clone(),
                }
            } else {
                if matches!(&config.auth, SshAuthMethod::Password { .. }) {
                    stages.push(ConnectionTestStage {
                        id: "transport".to_string(),
                        label: "Connect to remote host".to_string(),
                        success: false,
                        error: Some(
                            "SSH password authentication is not supported by flint-daemon yet. Please use Private Key or SSH Agent authentication."
                                .to_string(),
                        ),
                    });
                    return to_json_value(ConnectionTestReport {
                        success: false,
                        stages,
                        server_info: None,
                        resolved_container_access: None,
                    });
                }
                let identity_file = match &config.auth {
                    SshAuthMethod::PrivateKey { key_path, .. } => Some(key_path.clone()),
                    SshAuthMethod::Agent {
                        fallback_key_path, ..
                    } => fallback_key_path.clone(),
                    _ => None,
                };
                ActiveSshTransport::OpenSsh {
                    host: config.host.clone(),
                    port: config.port,
                    username: config.username.clone(),
                    identity_file,
                    proxy_jump: config.proxy_jump.clone(),
                }
            };

            match run_active_ssh_command(&transport, "uname -s; hostname; printf '%s\\n' \"$HOME\"")
                .await
            {
                Ok((stdout, stderr, code)) if code == 0 => {
                    let mut lines = stdout.lines();
                    let info = ServerInfo {
                        os_type: lines.next().unwrap_or("linux").trim().to_string(),
                        hostname: lines.next().unwrap_or(&config.host).trim().to_string(),
                        home_dir: lines.next().unwrap_or("/").trim().to_string(),
                    };
                    stages.push(ConnectionTestStage {
                        id: "transport".to_string(),
                        label: "Connect to remote host".to_string(),
                        success: true,
                        error: None,
                    });
                    let _ = stderr;
                    to_json_value(ConnectionTestReport {
                        success: true,
                        stages,
                        server_info: Some(info),
                        resolved_container_access: config.container.as_ref().map(|c| {
                            if c.access == "auto" {
                                "docker-exec".to_string()
                            } else {
                                c.access.clone()
                            }
                        }),
                    })
                }
                Ok((_, stderr, code)) => {
                    stages.push(ConnectionTestStage {
                        id: "transport".to_string(),
                        label: "Connect to remote host".to_string(),
                        success: false,
                        error: Some(if stderr.trim().is_empty() {
                            format!("Connection probe exited with status {code}")
                        } else {
                            stderr.trim().to_string()
                        }),
                    });
                    to_json_value(ConnectionTestReport {
                        success: false,
                        stages,
                        server_info: None,
                        resolved_container_access: None,
                    })
                }
                Err(err) => {
                    stages.push(ConnectionTestStage {
                        id: "transport".to_string(),
                        label: "Connect to remote host".to_string(),
                        success: false,
                        error: Some(err),
                    });
                    to_json_value(ConnectionTestReport {
                        success: false,
                        stages,
                        server_info: None,
                        resolved_container_access: None,
                    })
                }
            }
        });
    }

    // 7. ssh_list_docker_containers
    {
        router.register(
            "ssh_list_docker_containers",
            move |params, _events| async move {
                let req = unwrap_request(&params);
                let config = if req.is_null()
                    || req.as_object().is_some_and(|obj| {
                        obj.is_empty()
                            || (obj.len() == 1 && obj.get("config").is_some_and(Value::is_null))
                    }) {
                    None
                } else {
                    Some(extract_ssh_config(&params)?)
                };
                let docker_bin = config
                    .as_ref()
                    .and_then(|c| c.container.as_ref())
                    .map(|c| c.docker_path.trim())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| "docker".to_string());
                let format_arg = "{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.State}}";

                let is_local = config.as_ref().is_none_or(|c| {
                    c.host.trim().is_empty()
                        || c.host.eq_ignore_ascii_case("local")
                        || c.container.as_ref().is_some_and(|ct| ct.local)
                });

                if is_local {
                    let output = Command::new(&docker_bin)
                        .args(["ps", "-a", "--format", format_arg])
                        .output()
                        .await;
                    let containers = match output {
                        Ok(out) if out.status.success() => {
                            parse_docker_ps_output(&String::from_utf8_lossy(&out.stdout))
                        }
                        _ => Vec::new(),
                    };
                    return to_json_value(containers);
                }

                let Some(cfg) = config else {
                    return to_json_value(Vec::<DockerContainerInfo>::new());
                };
                let identity_file = match &cfg.auth {
                    SshAuthMethod::PrivateKey { key_path, .. } => Some(key_path.clone()),
                    SshAuthMethod::Agent {
                        fallback_key_path, ..
                    } => fallback_key_path.clone(),
                    _ => None,
                };
                let transport = ActiveSshTransport::OpenSsh {
                    host: cfg.host,
                    port: cfg.port,
                    username: cfg.username,
                    identity_file,
                    proxy_jump: cfg.proxy_jump,
                };
                let cmd = format!(
                    "{} ps -a --format {}",
                    shell_quote_posix(&docker_bin),
                    shell_quote_posix(format_arg)
                );
                let containers = match run_active_ssh_command(&transport, &cmd).await {
                    Ok((stdout, _, 0)) => parse_docker_ps_output(&stdout),
                    _ => Vec::new(),
                };
                to_json_value(containers)
            },
        );
    }

    // 8. ssh_list_wsl_distributions
    {
        router.register("ssh_list_wsl_distributions", move |_params, _events| async move {
            to_json_value(discover_wsl_distributions().await)
        });
    }

    // 9. ssh_disconnect
    {
        let store = Arc::clone(&store);
        router.register("ssh_disconnect", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                store.stop_forwards(Some(&id)).await;
                Ok(Value::Null)
            }
        });
    }

    // 10. ssh_disconnect_all
    {
        let store = Arc::clone(&store);
        router.register("ssh_disconnect_all", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                store.stop_forwards(None).await;
                Ok(Value::Null)
            }
        });
    }

    // 11. ssh_is_connected
    {
        let store = Arc::clone(&store);
        router.register("ssh_is_connected", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let connected = store.ssh_active.lock().await.contains_key(&id);
                Ok(Value::Bool(connected))
            }
        });
    }

    // 12. ssh_get_server_info
    {
        let store = Arc::clone(&store);
        router.register("ssh_get_server_info", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let info = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&id)
                    .map(|c| c.server_info.clone());
                to_json_value(info)
            }
        });
    }

    // 13. ssh_get_config
    {
        let store = Arc::clone(&store);
        router.register("ssh_get_config", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let host = require_str(req, &["host"], "host")?;
                let content = read_ssh_config_content(store.ssh_config_override.as_deref());
                let lookup = match content {
                    Some(raw) => {
                        let blocks = parse_ssh_config_content(&raw);
                        match resolve_ssh_config_from_blocks(&blocks, &host) {
                            Some(entry) => SshConfigLookupResult {
                                found: true,
                                config: Some(entry),
                            },
                            None => SshConfigLookupResult {
                                found: false,
                                config: None,
                            },
                        }
                    }
                    None => SshConfigLookupResult {
                        found: false,
                        config: None,
                    },
                };
                to_json_value(lookup)
            }
        });
    }

    // 14. ssh_list_config_hosts
    {
        let store = Arc::clone(&store);
        router.register("ssh_list_config_hosts", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let entries = read_ssh_config_content(store.ssh_config_override.as_deref())
                    .map(|raw| list_ssh_config_hosts_from_str(&raw))
                    .unwrap_or_default();
                to_json_value(entries)
            }
        });
    }

    // 15. remote_read_file
    {
        let store = Arc::clone(&store);
        router.register("remote_read_file", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let path = require_str(req, &["path"], "path")?;
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                match &conn.transport {
                    ActiveSshTransport::Local => {
                        let text = fs::read_to_string(&path)
                            .map_err(|err| format!("Failed to read '{path}': {err}"))?;
                        Ok(Value::String(text))
                    }
                    other => {
                        let cmd = format!("cat -- {}", shell_quote_posix(&path));
                        let (stdout, stderr, code) = run_active_ssh_command(other, &cmd).await?;
                        if code == 0 {
                            Ok(Value::String(stdout))
                        } else {
                            Err(format!(
                                "Failed to read remote file '{path}': {}",
                                stderr.trim()
                            ))
                        }
                    }
                }
            }
        });
    }

    // 16. remote_write_file
    {
        let store = Arc::clone(&store);
        router.register("remote_write_file", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let path = require_str(req, &["path"], "path")?;
                let content = extract_str(req, &["content"]).unwrap_or("");
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                match &conn.transport {
                    ActiveSshTransport::Local => {
                        let p = Path::new(&path);
                        if let Some(parent) = p.parent().filter(|d| !d.as_os_str().is_empty()) {
                            fs::create_dir_all(parent).map_err(|err| {
                                format!("Failed to create parent directory: {err}")
                            })?;
                        }
                        fs::write(p, content)
                            .map_err(|err| format!("Failed to write '{path}': {err}"))?;
                        Ok(Value::Null)
                    }
                    other => {
                        let cmd = format!("cat > {}", shell_quote_posix(&path));
                        let (_, stderr, code) = run_active_ssh_command_with_stdin(
                            other,
                            &cmd,
                            content.as_bytes(),
                            Duration::from_secs(120),
                        )
                        .await?;
                        if code == 0 {
                            Ok(Value::Null)
                        } else {
                            Err(format!(
                                "Failed to write remote file '{path}': {}",
                                stderr.trim()
                            ))
                        }
                    }
                }
            }
        });
    }

    // 17. remote_exists
    {
        let store = Arc::clone(&store);
        router.register("remote_exists", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let path = require_str(req, &["path"], "path")?;
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                match &conn.transport {
                    ActiveSshTransport::Local => Ok(Value::Bool(Path::new(&path).exists())),
                    other => {
                        let cmd = format!("test -e {}", shell_quote_posix(&path));
                        let (_, _, code) = run_active_ssh_command(other, &cmd).await?;
                        Ok(Value::Bool(code == 0))
                    }
                }
            }
        });
    }

    // 18. remote_read_dir
    {
        let store = Arc::clone(&store);
        router.register("remote_read_dir", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let path = require_str(req, &["path"], "path")?;
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                match &conn.transport {
                    ActiveSshTransport::Local => {
                        let mut entries = Vec::new();
                        for entry in fs::read_dir(&path)
                            .map_err(|err| format!("Failed to read dir '{path}': {err}"))?
                        {
                            let entry = entry.map_err(|err| format!("Read dir error: {err}"))?;
                            let entry_path = entry.path();
                            let sym_meta = fs::symlink_metadata(&entry_path).ok();
                            let meta = fs::metadata(&entry_path).ok();
                            let is_symlink = sym_meta
                                .as_ref()
                                .is_some_and(|m| m.file_type().is_symlink());
                            let is_dir = meta.as_ref().is_some_and(|m| m.is_dir());
                            let is_file = meta.as_ref().is_some_and(|m| m.is_file());
                            let size = meta.as_ref().map(|m| m.len());
                            let modified = meta
                                .as_ref()
                                .and_then(|m| m.modified().ok())
                                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                                .map(|d| d.as_secs());
                            entries.push(RemoteFileEntry {
                                name: entry.file_name().to_string_lossy().into_owned(),
                                path: entry_path.to_string_lossy().into_owned(),
                                is_dir,
                                is_file,
                                is_symlink,
                                size,
                                modified,
                            });
                        }
                        entries.sort_by(|a, b| {
                            b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name))
                        });
                        to_json_value(entries)
                    }
                    other => {
                        let cmd = format!("ls -1Ap -- {}", shell_quote_posix(&path));
                        let (stdout, stderr, code) = run_active_ssh_command(other, &cmd).await?;
                        if code != 0 {
                            return Err(format!(
                                "Failed to list remote dir '{path}': {}",
                                stderr.trim()
                            ));
                        }
                        let base = path.trim_end_matches('/');
                        let mut entries = Vec::new();
                        for line in stdout.lines().filter(|l| !l.trim().is_empty()) {
                            let is_dir = line.ends_with('/');
                            let name = line.trim_end_matches('/').to_string();
                            let full = if base.is_empty() {
                                format!("/{name}")
                            } else {
                                format!("{base}/{name}")
                            };
                            entries.push(RemoteFileEntry {
                                name,
                                path: full,
                                is_dir,
                                is_file: !is_dir,
                                is_symlink: false,
                                size: None,
                                modified: None,
                            });
                        }
                        to_json_value(entries)
                    }
                }
            }
        });
    }

    // 19. remote_get_tree
    {
        let store = Arc::clone(&store);
        router.register("remote_get_tree", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let path = require_str(req, &["path"], "path")?;
                let depth = req.get("depth").and_then(Value::as_u64).unwrap_or(2).min(8) as usize;
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                match &conn.transport {
                    ActiveSshTransport::Local => {
                        let tree = read_local_tree(Path::new(&path), depth)?;
                        to_json_value(tree)
                    }
                    other => {
                        let cmd = format!("ls -1Ap -- {}", shell_quote_posix(&path));
                        let (stdout, stderr, code) = run_active_ssh_command(other, &cmd).await?;
                        if code != 0 {
                            return Err(format!(
                                "Failed to inspect remote tree '{path}': {}",
                                stderr.trim()
                            ));
                        }
                        let base = path.trim_end_matches('/');
                        let children: Vec<RemoteTreeNode> = stdout
                            .lines()
                            .filter(|l| !l.trim().is_empty())
                            .map(|line| {
                                let is_dir = line.ends_with('/');
                                let name = line.trim_end_matches('/').to_string();
                                let full = if base.is_empty() {
                                    format!("/{name}")
                                } else {
                                    format!("{base}/{name}")
                                };
                                RemoteTreeNode {
                                    name,
                                    path: full,
                                    is_dir,
                                    children: if is_dir { Some(Vec::new()) } else { None },
                                }
                            })
                            .collect();
                        let root_name = Path::new(&path)
                            .file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or(&path)
                            .to_string();
                        to_json_value(RemoteTreeNode {
                            name: root_name,
                            path,
                            is_dir: true,
                            children: Some(children),
                        })
                    }
                }
            }
        });
    }

    // 20. remote_create_dir
    {
        let store = Arc::clone(&store);
        router.register("remote_create_dir", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let path = require_str(req, &["path"], "path")?;
                let recursive = req
                    .get("recursive")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                match &conn.transport {
                    ActiveSshTransport::Local => {
                        if recursive {
                            fs::create_dir_all(&path)
                        } else {
                            fs::create_dir(&path)
                        }
                        .map_err(|err| format!("Failed to create dir '{path}': {err}"))?;
                        Ok(Value::Null)
                    }
                    other => {
                        let flag = if recursive { "-p " } else { "" };
                        let cmd = format!("mkdir {flag}-- {}", shell_quote_posix(&path));
                        let (_, stderr, code) = run_active_ssh_command(other, &cmd).await?;
                        if code == 0 {
                            Ok(Value::Null)
                        } else {
                            Err(format!(
                                "Failed to create remote dir '{path}': {}",
                                stderr.trim()
                            ))
                        }
                    }
                }
            }
        });
    }

    // 21. remote_remove
    {
        let store = Arc::clone(&store);
        router.register("remote_remove", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let path = require_str(req, &["path"], "path")?;
                let recursive = req
                    .get("recursive")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                match &conn.transport {
                    ActiveSshTransport::Local => {
                        let p = Path::new(&path);
                        let res = if p.is_dir() {
                            if recursive {
                                fs::remove_dir_all(p)
                            } else {
                                fs::remove_dir(p)
                            }
                        } else {
                            fs::remove_file(p)
                        };
                        res.map_err(|err| format!("Failed to remove '{path}': {err}"))?;
                        Ok(Value::Null)
                    }
                    other => {
                        let flag = if recursive { "-rf" } else { "-f" };
                        let cmd = format!("rm {flag} -- {}", shell_quote_posix(&path));
                        let (_, stderr, code) = run_active_ssh_command(other, &cmd).await?;
                        if code == 0 {
                            Ok(Value::Null)
                        } else {
                            Err(format!("Failed to remove '{path}': {}", stderr.trim()))
                        }
                    }
                }
            }
        });
    }

    // 22. remote_rename
    {
        let store = Arc::clone(&store);
        router.register("remote_rename", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let old_path = require_str(req, &["oldPath", "old_path"], "oldPath")?;
                let new_path = require_str(req, &["newPath", "new_path"], "newPath")?;
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                match &conn.transport {
                    ActiveSshTransport::Local => {
                        fs::rename(&old_path, &new_path)
                            .map_err(|err| format!("Failed to rename '{old_path}': {err}"))?;
                        Ok(Value::Null)
                    }
                    other => {
                        let cmd = format!(
                            "mv -- {} {}",
                            shell_quote_posix(&old_path),
                            shell_quote_posix(&new_path)
                        );
                        let (_, stderr, code) = run_active_ssh_command(other, &cmd).await?;
                        if code == 0 {
                            Ok(Value::Null)
                        } else {
                            Err(format!("Failed to rename '{old_path}': {}", stderr.trim()))
                        }
                    }
                }
            }
        });
    }

    // The guard spans connection resolution, every I/O chunk and publication.
    for (command, upload) in [
        ("remote_download_to_local_path", false),
        ("remote_upload_from_local_path", true),
    ] {
        let store = Arc::clone(&store);
        let shutdown = router.subscribe_shutdown();
        router.register(command, move |params, events| {
            let store = Arc::clone(&store);
            let mut shutdown = shutdown.clone();
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let local = require_str(req, &["localPath", "local_path"], "localPath")?;
                let remote = require_str(req, &["remotePath", "remote_path"], "remotePath")?;
                let id = extract_str(req, &["transferId", "transfer_id"])
                    .map(str::to_owned)
                    .unwrap_or_else(|| Uuid::new_v4().to_string());
                let transfer = ActiveTransfer::register(&store.transfers, id, &events, upload)?;
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                let work = transfer.run(&conn.transport, Path::new(&local), &remote);
                tokio::pin!(work);
                let result = tokio::select! {
                    result = &mut work => result,
                    Ok(()) = async { shutdown.wait_for(|s| *s).await.map(|_| ()) } => {
                        transfer.token.cancel();
                        work.await
                    }
                };
                result.map_err(|e| format!("{command}: {e}"))
            }
        });
    }
    {
        let store = Arc::clone(&store);
        router.register("cancel_transfer", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let id = require_str(
                    unwrap_request(&params),
                    &["transferId", "transfer_id"],
                    "transferId",
                )?;
                let done = store
                    .transfers
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .cancel(id);
                if let Some(done) = done {
                    done.cancelled().await;
                }
                Ok(Value::Null)
            }
        });
    }

    // 26. remote_execute
    {
        let store = Arc::clone(&store);
        router.register("remote_execute", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let command = require_str(req, &["command"], "command")?;
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                let (stdout, stderr, exit_code) =
                    run_active_ssh_command(&conn.transport, &command).await?;
                Ok(json!([stdout, stderr, exit_code]))
            }
        });
    }

    // 27. remote_open_workspace
    {
        let store = Arc::clone(&store);
        router.register("remote_open_workspace", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let remote_path = require_str(req, &["remotePath", "remote_path"], "remotePath")?;

                let (conn_name, ssh_host) = {
                    let active = store.ssh_active.lock().await;
                    if let Some(conn) = active.get(&conn_id) {
                        (
                            if conn.config.name.trim().is_empty() {
                                conn.config.host.clone()
                            } else {
                                conn.config.name.clone()
                            },
                            Some(conn.config.host.clone()),
                        )
                    } else {
                        drop(active);
                        let saved = store.ssh_saved.lock().await;
                        if let Some(s) = saved.connections.iter().find(|c| c.id == conn_id) {
                            (s.name.clone(), Some(s.host.clone()))
                        } else {
                            (conn_id.clone(), None)
                        }
                    }
                };

                let ws = RemoteWorkspace {
                    workspace_id: Some(format!("remote-ws-{}", Uuid::new_v4().simple())),
                    connection_id: conn_id.clone(),
                    connection_name: conn_name,
                    remote_path: remote_path.clone(),
                    ssh_host,
                };
                let mut guard = store.remote_workspaces.lock().await;
                guard
                    .entries
                    .retain(|e| !(e.connection_id == conn_id && e.remote_path == remote_path));
                guard.entries.push(ws.clone());
                guard.active = Some(ws);
                save_json_struct(&store.remote_workspaces_path(), &*guard)?;
                Ok(Value::Null)
            }
        });
    }

    // 28. remote_close_workspace
    {
        let store = Arc::clone(&store);
        router.register("remote_close_workspace", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let mut guard = store.remote_workspaces.lock().await;
                guard.active = None;
                save_json_struct(&store.remote_workspaces_path(), &*guard)?;
                Ok(Value::Null)
            }
        });
    }

    // 29. remote_remove_workspace
    {
        let store = Arc::clone(&store);
        router.register("remote_remove_workspace", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let remote_path = require_str(req, &["remotePath", "remote_path"], "remotePath")?;
                let mut guard = store.remote_workspaces.lock().await;
                guard
                    .entries
                    .retain(|e| !(e.connection_id == conn_id && e.remote_path == remote_path));
                if guard
                    .active
                    .as_ref()
                    .is_some_and(|a| a.connection_id == conn_id && a.remote_path == remote_path)
                {
                    guard.active = None;
                }
                save_json_struct(&store.remote_workspaces_path(), &*guard)?;
                Ok(Value::Null)
            }
        });
    }

    // 30. remote_get_workspace_info
    {
        let store = Arc::clone(&store);
        router.register("remote_get_workspace_info", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let guard = store.remote_workspaces.lock().await;
                to_json_value(&guard.active)
            }
        });
    }

    // 31. ssh_start_port_forward
    {
        let store = Arc::clone(&store);
        router.register("ssh_start_port_forward", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req: PortForwardRequest = parse_request(&params)?;
                if req.connection_id.trim().is_empty() {
                    return Err("Missing 'connectionId' parameter".to_string());
                }
                if req.remote_port == 0 {
                    return Err("remotePort must be greater than 0".to_string());
                }
                let mut forwards = store.ssh_forwards.lock().await;
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&req.connection_id)
                    .cloned()
                    .ok_or("SSH connection is not active")?;
                let live = LiveForward::start(conn.transport, req).await?;
                let forward = live.snapshot();
                forwards.insert(forward.id.clone(), live);
                to_json_value(forward)
            }
        });
    }

    // 32. ssh_stop_port_forward
    {
        let store = Arc::clone(&store);
        router.register("ssh_stop_port_forward", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let forward_id = require_str(req, &["forwardId", "forward_id"], "forwardId")?;
                let live = store
                    .ssh_forwards
                    .lock()
                    .await
                    .remove(&forward_id)
                    .ok_or("Unknown port forward")?;
                live.stop().await;
                Ok(Value::Null)
            }
        });
    }

    // 33. ssh_list_port_forwards
    {
        let store = Arc::clone(&store);
        router.register("ssh_list_port_forwards", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_filter = extract_str(req, &["connectionId", "connection_id"])
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let guard = store.ssh_forwards.lock().await;
                let mut list: Vec<PortForward> = guard
                    .values()
                    .filter(|f| f.running())
                    .map(LiveForward::snapshot)
                    .filter(|f| conn_filter.is_none_or(|cid| f.connection_id == cid))
                    .collect();
                list.sort_by(|a, b| {
                    a.local_port
                        .cmp(&b.local_port)
                        .then_with(|| a.id.cmp(&b.id))
                });
                to_json_value(list)
            }
        });
    }

    // 34. ssh_list_remote_listening_ports
    {
        let store = Arc::clone(&store);
        router.register("ssh_list_remote_listening_ports", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let conn = store.ssh_active.lock().await.get(&conn_id).cloned();
                let Some(conn) = conn else {
                    return to_json_value(Vec::<RemoteListeningPort>::new());
                };
                if matches!(conn.transport, ActiveSshTransport::Local) {
                    return to_json_value(Vec::<RemoteListeningPort>::new());
                }
                let probe = "ss -ltnH 2>/dev/null || netstat -ltn 2>/dev/null";
                let mut ports = Vec::new();
                if let Ok((stdout, _, 0)) = run_active_ssh_command(&conn.transport, probe).await {
                    let mut seen = HashSet::new();
                    for line in stdout.lines() {
                        let fields: Vec<&str> = line.split_whitespace().collect();
                        if fields.len() < 4 {
                            continue;
                        }
                        let addr_field = fields[3];
                        if let Some((bind, port_str)) = addr_field.rsplit_once(':') {
                            if let Ok(port) = port_str.parse::<u16>() {
                                let bind_clean =
                                    bind.trim_matches(|c| c == '[' || c == ']').to_string();
                                if seen.insert((bind_clean.clone(), port)) {
                                    ports.push(RemoteListeningPort {
                                        port,
                                        bind_address: bind_clean,
                                        process: None,
                                        pid: None,
                                    });
                                }
                            }
                        }
                    }
                }
                ports.sort_by_key(|p| p.port);
                to_json_value(ports)
            }
        });
    }
}

// ============================================================================
// Section 2: Remote Connect & Account Devices (20 commands)
// ============================================================================

async fn remote_connect_status(
    store: &RemoteSparkVoiceStore,
) -> Result<RemoteConnectStatus, String> {
    let (remote_control_allowed, relay_url) = store.relay_bridge.host_pairing_status().await?;
    let connected = relay_url.is_some();
    let bot_connected = match store.weixin_bridge.get() {
        Some(wx) if wx.status().await.connected => Some("bot_weixin".to_string()),
        _ => None,
    };
    Ok(RemoteConnectStatus {
        remote_control_allowed,
        connections: vec![RemoteRouteStatus {
            method: "openbitfun_server".into(),
            relay_connected: connected,
            relay_url: relay_url.clone(),
            clients: Vec::new(),
        }],
        relay_connected: connected,
        relay_url,
        active_method: connected.then_some(RemoteConnectionMethod::OpenBitFunServer),
        clients: Vec::new(),
        bot_connected,
        bot_verbose_mode: store.remote_preferences.bot_verbose_mode,
    })
}

async fn emit_remote_connect_status(
    store: &RemoteSparkVoiceStore,
    events: &DaemonEventBus,
) -> Result<(), String> {
    events.emit(
        REMOTE_CONNECT_STATUS_EVENT,
        to_json_value(remote_connect_status(store).await?)?,
    );
    Ok(())
}

fn register_remote_connect_and_account_commands(
    router: &mut DaemonRouter,
    store: Arc<RemoteSparkVoiceStore>,
) {
    // Associate the bridge with its own daemon before the kernel startup
    // hook wires the native mailbox, and before account restore can dial.
    let bridge = Arc::clone(&store.relay_bridge);
    router.on_startup(move |events| bridge.attach_event_bus(events));

    // 1. remote_connect_get_device_info
    {
        let store = Arc::clone(&store);
        router.register("remote_connect_get_device_info", move |_params, _events| {
            let store = Arc::clone(&store);
            async move { to_json_value(store.ensure_device_info()) }
        });
    }

    // 2. remote_connect_get_lan_ip
    {
        router.register(
            "remote_connect_get_lan_ip",
            move |_params, _events| async move { Ok(Value::String(detect_lan_ip())) },
        );
    }

    // 3. remote_connect_get_lan_network_info
    {
        router.register(
            "remote_connect_get_lan_network_info",
            move |_params, _events| async move {
                let local_ip = detect_lan_ip();
                let info = LanNetworkInfo {
                    local_ip: local_ip.clone(),
                    gateway_ip: None,
                    available_ips: vec![LanNetworkInterface {
                        interface_name: "default".to_string(),
                        ip: local_ip,
                        gateway_ip: None,
                    }],
                };
                to_json_value(info)
            },
        );
    }

    // Only the authenticated account route is implemented in this daemon.
    {
        let store = Arc::clone(&store);
        router.register("remote_connect_get_methods", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let allowed = device::remote_control_allowed().map_err(|e| e.to_string())?;
                to_json_value([ConnectionMethodInfo {
                    id: "openbitfun_server".into(),
                    name: "Cloud Relay".into(),
                    available: allowed && store.relay_bridge.is_authenticated().await,
                    description: "Connect securely across networks via the Flint account relay."
                        .into(),
                }])
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("remote_connect_start", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let method = require_str(unwrap_request(&params), &["method"], "method")?;
                match method.as_str() {
                    "openbitfun_server" => {
                        store.relay_bridge.attach_event_bus(events.clone());
                        let invitation = store.relay_bridge.start_official_invitation().await?;
                        emit_remote_connect_status(&store, &events).await?;
                        to_json_value(invitation)
                    }
                    "weixin" | "bot_weixin" => {
                        if let Some(wx) = store.weixin_bridge.get() {
                            let status = wx.start(None).await?;
                            emit_remote_connect_status(&store, &events).await?;
                            to_json_value(status)
                        } else {
                            Err(format!("Unsupported remote connection method: '{method}'"))
                        }
                    }
                    "lan" => {
                        Err("Embedded LAN relay is disabled in this Flint desktop build".into())
                    }
                    other => Err(format!("Unsupported remote connection method: '{other}'")),
                }
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("remote_connect_stop", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                match extract_str(unwrap_request(&params), &["method"]) {
                    None | Some("openbitfun_server") => store.relay_bridge.stop_relay().await,
                    Some("weixin" | "bot_weixin") => {
                        if let Some(wx) = store.weixin_bridge.get() {
                            wx.stop(false).await?;
                        } else {
                            return Err("Unsupported remote connection method: 'weixin'".into());
                        }
                    }
                    Some("lan") => {} // A legacy stop must not stop the official route.
                    Some(other) => {
                        return Err(format!("Unsupported remote connection method: '{other}'"))
                    }
                }
                emit_remote_connect_status(&store, &events).await?;
                Ok(Value::Null)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("remote_connect_status", move |_params, _events| {
            let store = Arc::clone(&store);
            async move { to_json_value(remote_connect_status(&store).await?) }
        });
    }

    // 8. remote_connect_set_allowed
    {
        let store = Arc::clone(&store);
        router.register("remote_connect_set_allowed", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let allowed = req
                    .get("allowed")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| "Missing 'allowed' boolean parameter".to_string())?;
                store
                    .relay_bridge
                    .set_remote_control_allowed(allowed)
                    .await?;
                emit_remote_connect_status(&store, &events).await?;
                Ok(Value::Null)
            }
        });
    }

    // 9. account_login
    {
        let store = Arc::clone(&store);
        router.register("account_login", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                store.relay_bridge.attach_event_bus(events.clone());
                let requested_relay_url =
                    extract_str(req, &["relay_url", "relayUrl"]).map(str::to_string);

                if extract_str(req, &["user_id", "userId", "username"]).is_some() {
                    return Err("A local username is not an authenticated Relay account".into());
                }
                let user_id = store.relay_bridge.login_live(requested_relay_url).await?;
                store
                    .relay_bridge
                    .connect_devices()
                    .await
                    .map_err(|error| {
                        format!("Signed in to Relay, but device routing failed: {error}")
                    })?;
                Ok(json!({ "user_id": user_id }))
            }
        });
    }

    // 10. account_connect_devices
    {
        let store = Arc::clone(&store);
        router.register("account_connect_devices", move |_params, events| {
            let store = Arc::clone(&store);
            async move {
                store.relay_bridge.attach_event_bus(events.clone());
                to_json_value(store.relay_bridge.connect_devices().await?)
            }
        });
    }

    // 11. account_online_devices
    {
        let store = Arc::clone(&store);
        router.register("account_online_devices", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                to_json_value(
                    store
                        .relay_bridge
                        .online_devices_if_live()
                        .await
                        .unwrap_or_default(),
                )
            }
        });
    }

    // 12. account_execute_on_device
    {
        let store = Arc::clone(&store);
        router.register("account_execute_on_device", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let target_device_id = require_str(
                    req,
                    &["targetDeviceId", "target_device_id"],
                    "targetDeviceId",
                )?;
                let content = require_str(req, &["content"], "content")?;
                let session_id = extract_str(req, &["sessionId", "session_id"]).map(str::to_string);
                let agent_type = extract_str(req, &["agentType", "agent_type"]).map(str::to_string);
                let workspace_path =
                    extract_str(req, &["workspacePath", "workspace_path"]).map(str::to_string);
                let self_dev = store.ensure_device_info();
                if target_device_id == self_dev.device_id {
                    events.emit(
                        "account://execute-on-device",
                        json!({
                            "targetDeviceId": target_device_id,
                            "sessionId": session_id,
                            "content": content,
                            "agentType": agent_type,
                            "workspacePath": workspace_path,
                        }),
                    );
                    return Ok(Value::Null);
                }
                if store
                    .relay_bridge
                    .execute_on_device_if_live(
                        &target_device_id,
                        session_id,
                        content,
                        agent_type,
                        workspace_path,
                    )
                    .await?
                {
                    return Ok(Value::Null);
                }
                Err(format!(
                    "Target device '{target_device_id}' is not connected to the relay"
                ))
            }
        });
    }

    // 13. account_list_devices
    {
        let store = Arc::clone(&store);
        router.register("account_list_devices", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                if let Some(live) = store.relay_bridge.list_devices_if_live().await? {
                    return to_json_value(live);
                }
                to_json_value(store.load_account_devices())
            }
        });
    }

    // 14. account_update_device_alias
    {
        let store = Arc::clone(&store);
        router.register("account_update_device_alias", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let device_id = require_str(req, &["device_id", "deviceId"], "device_id")?;
                let alias = extract_str(req, &["device_alias", "deviceAlias"])
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);

                let updated_live = store
                    .relay_bridge
                    .update_device_alias_if_live(&device_id, alias.as_deref())
                    .await?;

                let mut devices = store.load_account_devices();
                if let Some(target) = devices.iter_mut().find(|d| d.device_id == device_id) {
                    target.device_alias = alias.clone();
                    save_json_struct(&store.account_devices_path(), &devices)?;
                } else if !updated_live {
                    return Err(format!("Account device '{device_id}' not found"));
                }

                let mut self_dev = store.ensure_device_info();
                if self_dev.device_id == device_id {
                    self_dev.device_alias = alias;
                    let _ = save_json_struct(&store.device_identity_path(), &self_dev);
                }
                Ok(Value::Null)
            }
        });
    }

    // 15. account_relay_capabilities
    {
        let store = Arc::clone(&store);
        router.register("account_relay_capabilities", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                if let Some(caps) = store.relay_bridge.relay_capabilities_if_live().await? {
                    return to_json_value(caps);
                }
                Ok(json!([])) // No authenticated Relay advertised any capabilities.
            }
        });
    }

    // 16. account_delete_device
    {
        let store = Arc::clone(&store);
        router.register("account_delete_device", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let device_id = require_str(
                    req,
                    &[
                        "targetDeviceId",
                        "target_device_id",
                        "device_id",
                        "deviceId",
                    ],
                    "targetDeviceId",
                )?;
                let _ = store.relay_bridge.delete_device_if_live(&device_id).await?;
                let mut devices = store.load_account_devices();
                devices.retain(|d| d.device_id != device_id);
                save_json_struct(&store.account_devices_path(), &devices)?;
                Ok(Value::Null)
            }
        });
    }

    // 17. account_device_rpc
    {
        let store = Arc::clone(&store);
        router.register("account_device_rpc", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let target_device_id = require_str(
                    req,
                    &["targetDeviceId", "target_device_id"],
                    "targetDeviceId",
                )?;
                let command_json =
                    require_str(req, &["commandJson", "command_json"], "commandJson")?;
                let _: Value = serde_json::from_str(&command_json)
                    .map_err(|err| format!("Invalid commandJson payload: {err}"))?;
                let timeout_ms = req
                    .get("timeoutMs")
                    .or_else(|| req.get("timeout_ms"))
                    .and_then(Value::as_u64);
                if let Some(response) = store
                    .relay_bridge
                    .device_rpc_if_live(&target_device_id, &command_json, timeout_ms)
                    .await?
                {
                    return Ok(Value::String(response));
                }
                Err(format!(
                    "Device RPC target '{target_device_id}' is not connected to relay"
                ))
            }
        });
    }

    // 18. account_subscribe_session
    {
        let store = Arc::clone(&store);
        router.register("account_subscribe_session", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let target_device_id = require_str(
                    req,
                    &["target_device_id", "targetDeviceId"],
                    "target_device_id",
                )?;
                let session_id = require_str(req, &["session_id", "sessionId"], "session_id")?;
                if let Some(sub_id) = store
                    .relay_bridge
                    .subscribe_session_if_live(
                        target_device_id.clone(),
                        session_id.clone(),
                        events.clone(),
                    )
                    .await?
                {
                    return Ok(Value::String(sub_id));
                }

                let sub_id = format!("sub-{}", Uuid::new_v4().simple());
                store.session_subscriptions.lock().await.insert(
                    sub_id.clone(),
                    SessionSubscriptionRecord {
                        target_device_id,
                        session_id: session_id.clone(),
                    },
                );
                events.emit(
                    RELAY_SESSION_READY_EVENT,
                    json!({
                        "sessionId": session_id,
                        "hasMore": false,
                        "oldestSeq": 0,
                        "cursor": 0,
                        "historyBatches": false,
                        "live": false,
                        "subscriptionId": sub_id,
                    }),
                );
                Ok(Value::String(sub_id))
            }
        });
    }

    // 19. account_unsubscribe_session
    {
        let store = Arc::clone(&store);
        router.register("account_unsubscribe_session", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let sub_id = require_str(
                    req,
                    &["subscription_id", "subscriptionId"],
                    "subscription_id",
                )?;
                let _ = store
                    .relay_bridge
                    .unsubscribe_session_if_live(&sub_id)
                    .await;
                store.session_subscriptions.lock().await.remove(&sub_id);
                Ok(Value::Null)
            }
        });
    }

    // 20. account_load_older_session
    {
        let store = Arc::clone(&store);
        router.register("account_load_older_session", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let sub_id = require_str(
                    req,
                    &["subscription_id", "subscriptionId"],
                    "subscription_id",
                )?;
                if store
                    .relay_bridge
                    .load_older_session_if_live(&sub_id)
                    .await?
                {
                    return Ok(Value::Null);
                }
                let guard = store.session_subscriptions.lock().await;
                let record = guard
                    .get(&sub_id)
                    .ok_or_else(|| format!("Unknown session subscription '{sub_id}'"))?;
                let _ = (&record.target_device_id, &record.session_id);
                Ok(Value::Null)
            }
        });
    }
}

// ============================================================================
// Section 3: Dispatch (12 commands; dispatch_list_jobs & dispatch_list_targets are in flint_native.rs)
// ============================================================================

const DISPATCH_MODEL_CONFIG_KEYS: [&str; 5] = [
    "models",
    "default_models",
    "agent_model_defaults",
    "agent_model_selections",
    "model_pools",
];

fn encode_device_dispatch_command(command: &str, args: Value) -> Result<String, String> {
    serde_json::to_string(&json!({
        "cmd": "host_invoke",
        "command": command,
        "args": args,
    }))
    .map_err(|err| format!("Failed to encode device dispatch command: {err}"))
}

fn decode_device_dispatch_response(raw: &str) -> Result<Value, String> {
    let envelope: Value =
        serde_json::from_str(raw).map_err(|err| format!("decode device RPC: {err}"))?;
    match envelope.get("resp").and_then(Value::as_str) {
        Some("host_invoke_result") if envelope.get("ok").and_then(Value::as_bool) == Some(true) => {
            Ok(envelope.get("value").cloned().unwrap_or(Value::Null))
        }
        Some("host_invoke_result") => Err(envelope
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Device dispatch target rejected the command")
            .to_string()),
        Some("error") => Err(envelope
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Device dispatch RPC failed")
            .to_string()),
        _ => Err("Device dispatch target returned an unexpected RPC envelope".to_string()),
    }
}

fn validate_dispatch_protocol_value(protocol: &Value) -> Result<(), String> {
    openbitfun_core::service::remote_ssh::dispatch_ssh::validate_dispatch_protocol(protocol, None)
        .map_err(|e| e.to_string())
}

async fn build_local_dispatch_model_summary(
    config_store: &ConfigStore,
) -> (bool, Vec<String>, Option<String>, Value) {
    let root = config_store.get_all().await;
    let ai = root.get("ai").unwrap_or(&Value::Null);
    let raw_models = ai
        .get("models")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut available_models = Vec::new();
    let mut catalog_models = Vec::new();
    for m in &raw_models {
        let enabled = m.get("enabled").and_then(Value::as_bool).unwrap_or(true);
        if !enabled {
            continue;
        }
        if let Some(id) = m
            .get("id")
            .or_else(|| m.get("model_name"))
            .or_else(|| m.get("modelName"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            available_models.push(id.to_string());
            catalog_models.push(json!({
                "id": id,
                "name": m.get("name").and_then(Value::as_str).unwrap_or(id),
                "modelName": m
                    .get("model_name")
                    .or_else(|| m.get("modelName"))
                    .and_then(Value::as_str)
                    .unwrap_or(id),
                "provider": m.get("provider").and_then(Value::as_str).unwrap_or("custom"),
                "enabled": true,
            }));
        }
    }

    let default_model = ai
        .get("default_models")
        .or_else(|| ai.get("defaultModels"))
        .and_then(|d| d.get("primary"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| available_models.first().cloned());

    let configured = !available_models.is_empty();
    let catalog = json!({
        "models": catalog_models,
        "defaultModel": default_model,
    });
    (configured, available_models, default_model, catalog)
}

async fn probe_local_workspace(workspace_path: &str) -> Value {
    let path_str = workspace_path.trim().to_string();
    let path_for_task = path_str.clone();
    tokio::task::spawn_blocking(move || {
        let path = Path::new(&path_for_task);
        let exists = !path_for_task.is_empty() && path.exists();
        let is_dir = exists && path.is_dir();
        if !is_dir {
            return json!({
                "path": path_for_task,
                "exists": exists,
                "isDirectory": false,
                "isGitRepository": false,
            });
        }

        let mut is_git = false;
        let mut trust_required = false;
        let mut branch: Option<String> = None;
        let mut dirty: Option<bool> = None;

        if let Ok(out) = process_manager::create_command("git")
            .args(["-C", &path_for_task, "rev-parse", "--is-inside-work-tree"])
            .output()
        {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let stderr = String::from_utf8_lossy(&out.stderr);
            if out.status.success() && stdout.trim() == "true" {
                is_git = true;
            } else if stderr.contains("dubious ownership") {
                is_git = true;
                trust_required = true;
            }
        } else if path.join(".git").exists() {
            is_git = true;
        }

        if is_git && !trust_required {
            if let Ok(out) = process_manager::create_command("git")
                .args(["-C", &path_for_task, "symbolic-ref", "--short", "HEAD"])
                .output()
            {
                if out.status.success() {
                    let b = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !b.is_empty() {
                        branch = Some(b);
                    }
                }
            }
            if branch.is_none() {
                if let Ok(out) = process_manager::create_command("git")
                    .args(["-C", &path_for_task, "rev-parse", "--short", "HEAD"])
                    .output()
                {
                    if out.status.success() {
                        let b = String::from_utf8_lossy(&out.stdout).trim().to_string();
                        if !b.is_empty() {
                            branch = Some(b);
                        }
                    }
                }
            }
            if let Ok(out) = process_manager::create_command("git")
                .args(["-C", &path_for_task, "status", "--porcelain"])
                .output()
            {
                if out.status.success() {
                    dirty = Some(!String::from_utf8_lossy(&out.stdout).trim().is_empty());
                }
            }
        }

        let mut obj = Map::new();
        obj.insert("path".to_string(), Value::String(path_for_task));
        obj.insert("exists".to_string(), Value::Bool(exists));
        obj.insert("isDirectory".to_string(), Value::Bool(is_dir));
        obj.insert("isGitRepository".to_string(), Value::Bool(is_git));
        if trust_required {
            obj.insert("trustRequired".to_string(), Value::Bool(true));
        }
        if let Some(b) = branch {
            obj.insert("branch".to_string(), Value::String(b));
        }
        if let Some(d) = dirty {
            obj.insert("dirty".to_string(), Value::Bool(d));
        }
        Value::Object(obj)
    })
    .await
    .unwrap_or_else(|_| {
        json!({
            "path": path_str,
            "exists": false,
            "isDirectory": false,
            "isGitRepository": false,
        })
    })
}

fn build_remote_ssh_probe_script(workspace_path: &str) -> String {
    let mut script = String::from(
        r#"LC_ALL=C
printf 'os=%s\n' "$(uname -s 2>/dev/null || true)"
printf 'arch=%s\n' "$(uname -m 2>/dev/null || true)"
printf 'home=%s\n' "$HOME"
if [ -x "$HOME/.local/bin/openbitfun" ]; then
  OPENBITFUN_BIN="$HOME/.local/bin/openbitfun"
elif [ -x "$HOME/.local/bin/flint" ]; then
  OPENBITFUN_BIN="$HOME/.local/bin/flint"
else
  OPENBITFUN_BIN="$(command -v openbitfun 2>/dev/null || command -v flint 2>/dev/null || true)"
fi
printf 'cli=%s\n' "$OPENBITFUN_BIN"
"#,
    );
    let trimmed = workspace_path.trim();
    if !trimmed.is_empty() {
        let quoted = shell_quote_posix(trimmed);
        script.push_str(&format!(
            r#"WS={quoted}
if [ -e "$WS" ]; then printf 'ws_exists=1\n'; else printf 'ws_exists=0\n'; fi
if [ -d "$WS" ]; then
  printf 'ws_is_dir=1\n'
  GIT_ERR="$(git -C "$WS" rev-parse --is-inside-work-tree 2>&1)"
  GIT_RC=$?
  if [ "$GIT_RC" -eq 0 ] && [ "$GIT_ERR" = "true" ]; then
    printf 'ws_is_git=1\n'
    printf 'ws_trust_required=0\n'
    BR="$(git -C "$WS" symbolic-ref --short HEAD 2>/dev/null || git -C "$WS" rev-parse --short HEAD 2>/dev/null || true)"
    printf 'ws_branch=%s\n' "$BR"
    if [ -n "$(git -C "$WS" status --porcelain 2>/dev/null | head -n 1)" ]; then
      printf 'ws_dirty=1\n'
    else
      printf 'ws_dirty=0\n'
    fi
  elif printf '%s' "$GIT_ERR" | grep -q 'dubious ownership'; then
    printf 'ws_is_git=1\n'
    printf 'ws_trust_required=1\n'
  else
    printf 'ws_is_git=0\n'
  fi
else
  printf 'ws_is_dir=0\n'
  printf 'ws_is_git=0\n'
fi
"#
        ));
    }
    script
}

fn parse_kv_lines(stdout: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in stdout.lines() {
        if let Some((k, v)) = line.split_once('=') {
            map.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    map
}

fn build_workspace_probe_from_kv(workspace_path: &str, kv: &HashMap<String, String>) -> Value {
    let exists = kv.get("ws_exists").is_some_and(|v| v == "1");
    let is_dir = kv.get("ws_is_dir").is_some_and(|v| v == "1");
    let is_git = kv.get("ws_is_git").is_some_and(|v| v == "1");
    let trust_required = kv.get("ws_trust_required").is_some_and(|v| v == "1");
    let branch = kv
        .get("ws_branch")
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let dirty = kv.get("ws_dirty").map(|v| v == "1");

    let mut obj = Map::new();
    obj.insert(
        "path".to_string(),
        Value::String(workspace_path.to_string()),
    );
    obj.insert("exists".to_string(), Value::Bool(exists));
    obj.insert("isDirectory".to_string(), Value::Bool(is_dir));
    obj.insert("isGitRepository".to_string(), Value::Bool(is_git));
    if trust_required {
        obj.insert("trustRequired".to_string(), Value::Bool(true));
    }
    if let Some(b) = branch {
        obj.insert("branch".to_string(), Value::String(b));
    }
    if let Some(d) = dirty {
        obj.insert("dirty".to_string(), Value::Bool(d));
    }
    Value::Object(obj)
}

fn extract_syncable_model_config(root: &Value) -> Result<Map<String, Value>, String> {
    let ai = root
        .get("ai")
        .and_then(Value::as_object)
        .ok_or_else(|| "exported model configuration has no AI section".to_string())?;

    let models = ai
        .get("models")
        .and_then(Value::as_array)
        .ok_or_else(|| "the controller has no configured AI models to sync".to_string())?;
    let has_enabled = models
        .iter()
        .any(|m| m.get("enabled").and_then(Value::as_bool).unwrap_or(true));
    if !has_enabled {
        return Err("no enabled AI model is configured on this device to sync".to_string());
    }

    // Strip local-only subscription OAuth tokens before syncing to another host.
    let sanitized_models: Vec<Value> = models
        .iter()
        .cloned()
        .map(|mut m| {
            if let Some(auth_obj) = m.get_mut("auth").and_then(Value::as_object_mut) {
                auth_obj.remove("access_token");
                auth_obj.remove("accessToken");
                auth_obj.remove("refresh_token");
                auth_obj.remove("refreshToken");
                auth_obj.remove("id_token");
                auth_obj.remove("idToken");
            }
            m
        })
        .collect();

    let mut payload = Map::new();
    payload.insert("models".to_string(), Value::Array(sanitized_models));

    let aliases: [(&str, &str); 4] = [
        ("default_models", "defaultModels"),
        ("agent_model_defaults", "agentModelDefaults"),
        ("agent_model_selections", "agentModelSelections"),
        ("model_pools", "modelPools"),
    ];
    for (snake, camel) in aliases {
        if let Some(value) = ai.get(snake).or_else(|| ai.get(camel)) {
            payload.insert(snake.to_string(), value.clone());
        }
    }
    Ok(payload)
}

fn merge_target_model_config(
    existing: Option<&str>,
    payload: &Map<String, Value>,
) -> Result<String, String> {
    if let Some(unexpected) = payload
        .keys()
        .find(|key| !DISPATCH_MODEL_CONFIG_KEYS.contains(&key.as_str()))
    {
        return Err(format!(
            "model configuration payload has unexpected key '{unexpected}'"
        ));
    }
    if payload
        .get("models")
        .and_then(Value::as_array)
        .is_none_or(|models| models.is_empty())
    {
        return Err("the controller has no configured AI models to sync".to_string());
    }

    let mut root = match existing.map(str::trim).filter(|text| !text.is_empty()) {
        Some(text) => serde_json::from_str::<Value>(text).map_err(|err| {
            format!("target app.json exists but is not valid JSON; refusing to overwrite it: {err}")
        })?,
        None => Value::Object(Map::new()),
    };
    let root_map = root.as_object_mut().ok_or_else(|| {
        "target app.json is not a JSON object; refusing to overwrite it".to_string()
    })?;
    let ai = root_map
        .entry("ai".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let ai_map = ai.as_object_mut().ok_or_else(|| {
        "target app.json has a non-object `ai` section; refusing to overwrite it".to_string()
    })?;
    for (key, value) in payload {
        ai_map.insert(key.clone(), value.clone());
    }
    serde_json::to_string_pretty(&root)
        .map_err(|err| format!("encode merged target app.json: {err}"))
}

fn locate_remote_target_config_script() -> &'static str {
    r#"LC_ALL=C
case "$(uname -s 2>/dev/null)" in
  Darwin)
    if [ -d "$HOME/Library/Application Support/flint/config" ] || [ -x "$HOME/.local/bin/flint" ]; then
      CONFIG_DIR="$HOME/Library/Application Support/flint/config"
    else
      CONFIG_DIR="$HOME/Library/Application Support/openbitfun/config"
    fi
    ;;
  Linux)
    if [ -d "${XDG_CONFIG_HOME:-$HOME/.config}/flint/config" ] || [ -x "$HOME/.local/bin/flint" ]; then
      CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/flint/config"
    else
      CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/openbitfun/config"
    fi
    ;;
  *) printf 'os=unsupported\n'; exit 0 ;;
esac
printf 'os=supported\n'
printf 'dir=%s\n' "$CONFIG_DIR"
if [ -f "$CONFIG_DIR/app.json" ]; then printf 'config=1\n'; else printf 'config=0\n'; fi
"#
}

fn register_dispatch_commands(router: &mut DaemonRouter, store: Arc<RemoteSparkVoiceStore>) {
    // 1. dispatch_probe_target
    {
        let store = Arc::clone(&store);
        router.register("dispatch_probe_target", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let target_val = req
                    .get("target")
                    .ok_or_else(|| "Missing 'target' parameter".to_string())?;
                let target: DispatchTargetRequest = serde_json::from_value(target_val.clone())
                    .map_err(|err| format!("Invalid dispatch target: {err}"))?;

                let (model_configured, ai_models, default_model, model_catalog) =
                    build_local_dispatch_model_summary(&store.config_store).await;

                match target {
                    DispatchTargetRequest::Local => Ok(json!({
                        "cliInstalled": true,
                        "cliPath": std::env::current_exe().ok().map(|p| p.to_string_lossy().into_owned()),
                        "os": std::env::consts::OS,
                        "arch": std::env::consts::ARCH,
                        "installSupported": true,
                        "protocol": {
                            "productId": "flint",
                            "dataNamespace": "flint",
                            "protocolVersion": 4,
                            "cliVersion": env!("CARGO_PKG_VERSION"),
                            "os": std::env::consts::OS,
                            "arch": std::env::consts::ARCH,
                            "capabilities": ["dispatch_v4", "usageReport", "readFile", "readFileChunk"],
                            "modelConfigured": model_configured,
                            "availableModels": ai_models,
                            "defaultModel": default_model,
                            "modelCatalog": model_catalog,
                        }
                    })),
                    DispatchTargetRequest::Ssh {
                        connection_id,
                        workspace_path,
                    } => {
                        let active = store.ssh_active.lock().await.get(&connection_id).cloned();
                        let Some(conn) = active else {
                            return Ok(json!({
                                "cliInstalled": false,
                                "os": "unknown",
                                "arch": "unknown",
                                "installSupported": false,
                                "protocolError": format!("SSH connection '{connection_id}' is not connected"),
                            }));
                        };
                        if conn.config.container.is_some() {
                            return Err(
                                "SSH dispatch does not support Docker-container connection targets"
                                    .to_string(),
                            );
                        }

                        if matches!(conn.transport, ActiveSshTransport::Local) {
                            let ws_probe = if workspace_path.trim().is_empty() {
                                None
                            } else {
                                Some(probe_local_workspace(&workspace_path).await)
                            };
                            let cli_path = which::which("openbitfun")
                                .or_else(|_| which::which("flint"))
                                .ok()
                                .or_else(|| std::env::current_exe().ok())
                                .map(|p| p.to_string_lossy().into_owned());
                            let mut protocol = json!({
                                "productId": "flint",
                                "dataNamespace": "flint",
                                "protocolVersion": 4,
                                "cliVersion": env!("CARGO_PKG_VERSION"),
                                "os": std::env::consts::OS,
                                "arch": std::env::consts::ARCH,
                                "capabilities": ["dispatch_v4", "usageReport", "readFile", "readFileChunk"],
                                "modelConfigured": model_configured,
                                "availableModels": ai_models,
                                "defaultModel": default_model,
                                "modelCatalog": model_catalog,
                            });
                            if let Some(ws) = ws_probe {
                                protocol["workspace"] = ws;
                            }
                            return Ok(json!({
                                "cliInstalled": cli_path.is_some(),
                                "cliPath": cli_path,
                                "os": std::env::consts::OS,
                                "arch": std::env::consts::ARCH,
                                "installSupported": false,
                                "protocol": protocol,
                            }));
                        }

                        // Real remote SSH / WSL probe via POSIX shell + remote CLI dispatch probe.
                        let probe_script = build_remote_ssh_probe_script(&workspace_path);
                        let (stdout, stderr, exit_code) = run_active_ssh_command_with_stdin(
                            &conn.transport,
                            &probe_script,
                            &[],
                            Duration::from_secs(30),
                        )
                        .await?;
                        if exit_code != 0 {
                            let detail = if stderr.trim().is_empty() {
                                stdout.trim()
                            } else {
                                stderr.trim()
                            };
                            return Err(format!(
                                "probe SSH dispatch target failed (exit {exit_code}): {}",
                                detail.chars().take(500).collect::<String>()
                            ));
                        }

                        let kv = parse_kv_lines(&stdout);
                        let remote_os = kv
                            .get("os")
                            .filter(|s| !s.is_empty())
                            .cloned()
                            .unwrap_or_else(|| conn.server_info.os_type.clone());
                        let remote_arch = kv
                            .get("arch")
                            .filter(|s| !s.is_empty())
                            .cloned()
                            .unwrap_or_else(|| "unknown".to_string());
                        let cli_path = kv
                            .get("cli")
                            .map(String::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string);

                        let mut protocol: Option<Value> = None;
                        let mut protocol_error: Option<String> = None;

                        if let Some(ref cli) = cli_path {
                            let probe_req = if workspace_path.trim().is_empty() {
                                json!({})
                            } else {
                                json!({ "workspacePath": workspace_path.trim() })
                            };
                            let probe_bytes = serde_json::to_vec(&probe_req)
                                .map_err(|err| format!("serialize remote probe request: {err}"))?;
                            let cmd = format!("{} dispatch probe", shell_quote_posix(cli));
                            match run_active_ssh_command_with_stdin(
                                &conn.transport,
                                &cmd,
                                &probe_bytes,
                                Duration::from_secs(30),
                            )
                            .await
                            {
                                Ok((p_out, _p_err, p_rc)) if p_rc == 0 => {
                                    match serde_json::from_str::<Value>(p_out.trim()) {
                                        Ok(mut parsed) => {
                                            if !workspace_path.trim().is_empty()
                                                && parsed.get("workspace").is_none()
                                            {
                                                parsed["workspace"] = build_workspace_probe_from_kv(
                                                    workspace_path.trim(),
                                                    &kv,
                                                );
                                            }
                                            protocol_error =
                                                validate_dispatch_protocol_value(&parsed).err();
                                            protocol = Some(parsed);
                                        }
                                        Err(err) => {
                                            protocol_error = Some(format!(
                                                "dispatch probe returned invalid JSON: {err} ({})",
                                                p_out.trim().chars().take(240).collect::<String>()
                                            ));
                                        }
                                    }
                                }
                                Ok((p_out, p_err, p_rc)) => {
                                    let detail = if p_err.trim().is_empty() {
                                        p_out.trim()
                                    } else {
                                        p_err.trim()
                                    };
                                    protocol_error = Some(format!(
                                        "dispatch probe failed (exit {p_rc}): {}",
                                        detail.chars().take(400).collect::<String>()
                                    ));
                                }
                                Err(err) => {
                                    protocol_error = Some(err);
                                }
                            }
                        } else if !workspace_path.trim().is_empty() {
                            // Surface real workspace inspection even before CLI install so callers
                            // see real exists/isDirectory/isGitRepository facts instead of placeholders.
                            protocol_error = Some(
                                "OpenBitFun/Flint CLI is not installed on the SSH target"
                                    .to_string(),
                            );
                            let ws = build_workspace_probe_from_kv(workspace_path.trim(), &kv);
                            return Ok(json!({
                                "cliInstalled": false,
                                "cliPath": Value::Null,
                                "os": remote_os,
                                "arch": remote_arch,
                                "installSupported": false,
                                "protocolError": protocol_error,
                                "workspace": ws,
                            }));
                        }

                        Ok(json!({
                            "cliInstalled": cli_path.is_some(),
                            "cliPath": cli_path,
                            "os": remote_os,
                            "arch": remote_arch,
                            "installSupported": false,
                            "protocolError": protocol_error,
                            "protocol": protocol,
                        }))
                    }
                    DispatchTargetRequest::Device {
                        device_id,
                        workspace_path,
                    } => {
                        if device_id.trim().is_empty() {
                            return Err("Device dispatch requires a deviceId".to_string());
                        }
                        let self_dev = store.ensure_device_info();
                        if device_id == self_dev.device_id {
                            let ws_probe = probe_local_workspace(&workspace_path).await;
                            return Ok(json!({
                                "cliInstalled": true,
                                "os": std::env::consts::OS,
                                "arch": std::env::consts::ARCH,
                                "installSupported": false,
                                "protocol": {
                                    "productId": "flint",
                                    "dataNamespace": "flint",
                                    "protocolVersion": 4,
                                    "cliVersion": env!("CARGO_PKG_VERSION"),
                                    "os": std::env::consts::OS,
                                    "arch": std::env::consts::ARCH,
                                    "capabilities": ["dispatch_v4", "usageReport", "readFile", "readFileChunk"],
                                    "modelConfigured": model_configured,
                                    "availableModels": ai_models,
                                    "defaultModel": default_model,
                                    "modelCatalog": model_catalog,
                                    "workspace": ws_probe,
                                }
                            }));
                        }

                        // Real cross-device probe via Relay encrypted `host_invoke` RPC.
                        let rpc_args = if workspace_path.trim().is_empty() {
                            json!({})
                        } else {
                            json!({ "workspacePath": workspace_path.trim() })
                        };
                        let command_json =
                            encode_device_dispatch_command("dispatch_target_probe", rpc_args)?;
                        match store
                            .relay_bridge
                            .device_rpc_if_live(&device_id, &command_json, Some(30_000))
                            .await
                        {
                            Ok(Some(raw)) => {
                                let protocol = decode_device_dispatch_response(&raw)?;
                                let protocol_error =
                                    validate_dispatch_protocol_value(&protocol).err();
                                let remote_os = protocol
                                    .get("os")
                                    .and_then(Value::as_str)
                                    .unwrap_or("unknown")
                                    .to_string();
                                let remote_arch = protocol
                                    .get("arch")
                                    .and_then(Value::as_str)
                                    .unwrap_or("unknown")
                                    .to_string();
                                Ok(json!({
                                    "cliInstalled": true,
                                    "cliPath": Value::Null,
                                    "os": remote_os,
                                    "arch": remote_arch,
                                    "installSupported": false,
                                    "protocolError": protocol_error,
                                    "protocol": protocol,
                                }))
                            }
                            Ok(None) => Ok(json!({
                                "cliInstalled": false,
                                "os": "unknown",
                                "arch": "unknown",
                                "installSupported": false,
                                "protocolError": format!(
                                    "Device '{device_id}' is unreachable: account relay session is not authenticated"
                                ),
                            })),
                            Err(err) => Err(err),
                        }
                    }
                }
            }
        });
    }

    // 2. dispatch_sync_model_config
    {
        let store = Arc::clone(&store);
        router.register("dispatch_sync_model_config", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let connection_id =
                    require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&connection_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{connection_id}' is not connected"))?;
                if conn.config.container.is_some() {
                    return Err(
                        "SSH dispatch does not support Docker-container connection targets"
                            .to_string(),
                    );
                }

                let config_root = store.config_store.get_all().await;
                let payload = extract_syncable_model_config(&config_root)?;

                if matches!(conn.transport, ActiveSshTransport::Local) {
                    let config_dir = PathBuf::from(&conn.server_info.home_dir)
                        .join(".config")
                        .join("flint")
                        .join("config");
                    let config_path = config_dir.join("app.json");
                    let existing = if config_path.is_file() {
                        Some(fs::read_to_string(&config_path).map_err(|err| {
                            format!(
                                "read existing target app.json; refusing to overwrite it blindly: {err}"
                            )
                        })?)
                    } else {
                        None
                    };
                    let merged = merge_target_model_config(existing.as_deref(), &payload)?;
                    fs::create_dir_all(&config_dir).map_err(|err| {
                        format!(
                            "Failed to create target config directory '{}': {err}",
                            config_dir.display()
                        )
                    })?;
                    let staging_path = config_dir.join("app.json.flint-sync.tmp");
                    fs::write(&staging_path, merged.as_bytes()).map_err(|err| {
                        format!(
                            "Failed to stage merged target app.json '{}': {err}",
                            staging_path.display()
                        )
                    })?;
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        let _ = fs::set_permissions(
                            &staging_path,
                            fs::Permissions::from_mode(0o600),
                        );
                    }
                    fs::rename(&staging_path, &config_path).map_err(|err| {
                        let _ = fs::remove_file(&staging_path);
                        format!(
                            "Failed to commit target app.json '{}': {err}",
                            config_path.display()
                        )
                    })?;
                    return Ok(Value::Null);
                }

                // Step 1: Locate target config directory on remote Linux/macOS host.
                let (loc_out, loc_err, loc_rc) = run_active_ssh_command_with_stdin(
                    &conn.transport,
                    locate_remote_target_config_script(),
                    &[],
                    Duration::from_secs(30),
                )
                .await?;
                if loc_rc != 0 {
                    let detail = if loc_err.trim().is_empty() {
                        loc_out.trim()
                    } else {
                        loc_err.trim()
                    };
                    return Err(format!(
                        "inspect SSH dispatch target config failed (exit {loc_rc}): {detail}"
                    ));
                }
                let kv = parse_kv_lines(&loc_out);
                if kv.get("os").map(String::as_str) == Some("unsupported") {
                    return Err(
                        "model configuration sync supports only Linux and macOS SSH targets"
                            .to_string(),
                    );
                }
                let config_dir = kv
                    .get("dir")
                    .map(String::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        "could not resolve the target OpenBitFun/Flint config directory".to_string()
                    })?
                    .to_string();
                let config_path = format!("{config_dir}/app.json");

                // Step 2: Read existing target app.json if present (never blindly overwrite).
                let existing = if kv.get("config").map(String::as_str) == Some("1") {
                    let read_cmd = format!("cat {}", shell_quote_posix(&config_path));
                    let (r_out, r_err, r_rc) = run_active_ssh_command_with_stdin(
                        &conn.transport,
                        &read_cmd,
                        &[],
                        Duration::from_secs(30),
                    )
                    .await?;
                    if r_rc != 0 {
                        return Err(format!(
                            "read existing target app.json; refusing to overwrite it blindly (exit {r_rc}): {}",
                            r_err.trim()
                        ));
                    }
                    Some(r_out)
                } else {
                    None
                };

                // Step 3: Merge only the 5 AI model-config keys, preserving all other settings.
                let merged = merge_target_model_config(existing.as_deref(), &payload)?;

                // Step 4: Stage via stdin (never argv) with 0700 dir / 0600 file and atomic mv.
                let staging_path = format!("{config_path}.flint-sync.tmp");
                let write_cmd = format!(
                    "umask 077; mkdir -p {dir} && chmod 700 \"$(dirname {dir})\" {dir} && cat > {staged} && chmod 600 {staged} && mv -f {staged} {config}",
                    dir = shell_quote_posix(&config_dir),
                    staged = shell_quote_posix(&staging_path),
                    config = shell_quote_posix(&config_path),
                );
                let (w_out, w_err, w_rc) = run_active_ssh_command_with_stdin(
                    &conn.transport,
                    &write_cmd,
                    merged.as_bytes(),
                    Duration::from_secs(30),
                )
                .await?;
                if w_rc != 0 {
                    let detail = if w_err.trim().is_empty() {
                        w_out.trim()
                    } else {
                        w_err.trim()
                    };
                    return Err(format!(
                        "Failed to sync model configuration to SSH target (exit {w_rc}): {detail}"
                    ));
                }
                Ok(Value::Null)
            }
        });
    }

    // 3. dispatch_submit
    {
        let store = Arc::clone(&store);
        router.register("dispatch_submit", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req: DispatchSubmitRequest = parse_request(&params)?;
                if req.job_id.trim().is_empty() {
                    return Err("Missing 'jobId' parameter".to_string());
                }
                if req.session_id.trim().is_empty() {
                    return Err("Missing 'sessionId' parameter".to_string());
                }
                // Serialize repeated/conflicting submissions of this identity, not all targets.
                use std::hash::{Hash, Hasher};
                let mut hash = std::collections::hash_map::DefaultHasher::new();
                req.job_id.hash(&mut hash);
                let _job_guard = store.dispatch_submit_locks
                    [hash.finish() as usize % store.dispatch_submit_locks.len()]
                .lock()
                .await;
                let existing = dispatch_runtime::bound_record(&store, &req)
                    .await
                    .map_err(|e| format!("{e:#}"))?;
                if !matches!(req.target, DispatchTargetRequest::Local) {
                    return dispatch_runtime::submit_remote(&store, req, existing, &events)
                        .await
                        .map_err(|e| format!("{e:#}"));
                }
                let now = now_rfc3339();
                let target = DispatchTarget::Local;
                let workspace_path = req.source_workspace_path.clone().unwrap_or_default();
                let prompt_preview: String = req.prompt.chars().take(160).collect();
                let record = OutboundDispatchRecord {
                    submit_fingerprint: None,
                    job_id: req.job_id.clone(),
                    target,
                    session_id: req.session_id.clone(),
                    source_workspace_path: req.source_workspace_path,
                    source_workspace_id: req.source_workspace_id,
                    baseline_worktree_id: None,
                    baseline_worktree_path: None,
                    baseline_project_workspace_path: None,
                    base_commit: req.base_ref,
                    branch: None,
                    remote_url: None,
                    synced_head_commit: None,
                    workspace_path,
                    prompt_preview,
                    title: req.title,
                    agent_type: Some(req.agent_type),
                    approval_policy: Some(req.approval_policy),
                    model: req.model,
                    reasoning_preset: req.reasoning_preset,
                    last_cursor: 1,
                    last_state: "queued".to_string(),
                    created_at: now.clone(),
                    updated_at: now.clone(),
                };

                {
                    let mut jobs = store.dispatch_jobs.lock().await;
                    jobs.retain(|j| j.job_id != record.job_id);
                    jobs.push(record);
                }
                store.persist_dispatch_jobs().await?;

                let mut log = store.load_dispatch_events_async(&req.job_id).await;
                log.events.push(json!({
                    "type": "jobState",
                    "timestamp": now,
                    "state": "queued",
                    "message": "Job submitted to daemon dispatch queue",
                }));
                store.save_dispatch_events_async(&req.job_id, log).await?;

                events.emit(
                    DISPATCH_JOB_UPDATED_EVENT,
                    json!({ "jobId": req.job_id, "state": "queued" }),
                );

                Ok(json!({
                    "accepted": true,
                    "jobId": req.job_id,
                    "sessionId": req.session_id,
                    "state": "queued",
                }))
            }
        });
    }

    // 4. dispatch_status
    {
        let store = Arc::clone(&store);
        router.register("dispatch_status", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let job_id = require_str(req, &["jobId", "job_id"], "jobId")?;
                if let Some(receipt) =
                    dispatch_runtime::forward_remote(&store, &job_id, "status", req)
                        .await
                        .map_err(|e| format!("{e:#}"))?
                {
                    return Ok(receipt);
                }
                let cursor = req.get("cursor").and_then(Value::as_u64).unwrap_or(0) as usize;
                let job = {
                    let jobs = store.dispatch_jobs.lock().await;
                    jobs.iter()
                        .find(|j| j.job_id == job_id)
                        .cloned()
                        .ok_or_else(|| format!("Dispatch job '{job_id}' not found"))?
                };
                let log = store.load_dispatch_events_async(&job_id).await;
                let total = log.events.len();
                let (slice, cursor_reset) = if cursor > total {
                    (log.events.clone(), true)
                } else {
                    (log.events[cursor..].to_vec(), false)
                };
                Ok(json!({
                    "state": job.last_state,
                    "cursor": total,
                    "events": slice,
                    "pendingPermissions": log.pending_permissions,
                    "cursorReset": cursor_reset,
                    "historyTruncated": false,
                    "eventLogComplete": true,
                    "omittedEventCount": 0,
                    "lastError": log.last_error,
                }))
            }
        });
    }

    // 5. dispatch_cancel
    {
        let store = Arc::clone(&store);
        router.register("dispatch_cancel", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let job_id = require_str(req, &["jobId", "job_id"], "jobId")?;
                if let Some(receipt) =
                    dispatch_runtime::forward_remote(&store, &job_id, "cancel", req)
                        .await
                        .map_err(|e| format!("{e:#}"))?
                {
                    return Ok(receipt);
                }
                let now = now_rfc3339();
                let (found, already_terminal) = {
                    let mut jobs = store.dispatch_jobs.lock().await;
                    if let Some(job) = jobs.iter_mut().find(|j| j.job_id == job_id) {
                        let terminal = matches!(
                            job.last_state.as_str(),
                            "succeeded" | "failed" | "cancelled"
                        );
                        if !terminal {
                            job.last_state = "cancelled".to_string();
                            job.updated_at = now.clone();
                        }
                        (true, terminal)
                    } else {
                        (false, false)
                    }
                };
                if !found || already_terminal {
                    return Ok(json!({ "cancelled": false }));
                }
                store.persist_dispatch_jobs().await?;

                let mut log = store.load_dispatch_events_async(&job_id).await;
                log.events.push(json!({
                    "type": "jobState",
                    "timestamp": now,
                    "state": "cancelled",
                    "message": "Cancelled by controller",
                }));
                log.pending_permissions.clear();
                store.save_dispatch_events_async(&job_id, log).await?;

                events.emit(
                    DISPATCH_JOB_UPDATED_EVENT,
                    json!({ "jobId": job_id, "state": "cancelled" }),
                );
                Ok(json!({ "cancelled": true }))
            }
        });
    }

    // 6. dispatch_sync_result
    {
        let store = Arc::clone(&store);
        router.register("dispatch_sync_result", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let job_id = require_str(req, &["jobId", "job_id"], "jobId")?;
                if let Some(receipt) =
                    dispatch_runtime::forward_remote(&store, &job_id, "sync_result", req)
                        .await
                        .map_err(|e| format!("{e:#}"))?
                {
                    return Ok(receipt);
                }
                let job = {
                    let jobs = store.dispatch_jobs.lock().await;
                    jobs.iter()
                        .find(|j| j.job_id == job_id)
                        .cloned()
                        .ok_or_else(|| format!("Dispatch job '{job_id}' not found"))?
                };
                let base_commit = job
                    .base_commit
                    .clone()
                    .unwrap_or_else(|| "HEAD".to_string());
                let branch = job
                    .branch
                    .clone()
                    .unwrap_or_else(|| format!("dispatch/{job_id}"));
                Ok(json!({
                    "changed": false,
                    "branch": branch,
                    "baseCommit": base_commit,
                    "headCommit": base_commit,
                    "commitCount": 0,
                    "changes": [],
                    "truncatedChanges": false,
                    "baselineWorktreePath": job.baseline_worktree_path,
                    "syncedHeadCommit": job.synced_head_commit,
                }))
            }
        });
    }

    // 7. dispatch_answer
    {
        let store = Arc::clone(&store);
        router.register("dispatch_answer", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let job_id = require_str(req, &["jobId", "job_id"], "jobId")?;
                if let Some(receipt) =
                    dispatch_runtime::forward_remote(&store, &job_id, "answer", req)
                        .await
                        .map_err(|e| format!("{e:#}"))?
                {
                    return Ok(receipt);
                }
                let request_id = require_str(req, &["requestId", "request_id"], "requestId")?;
                let reply = require_str(req, &["reply"], "reply")?;
                let feedback = extract_str(req, &["feedback"]).map(str::to_string);
                let mut log = store.load_dispatch_events_async(&job_id).await;
                let before = log.pending_permissions.len();
                log.pending_permissions.retain(|p| {
                    p.get("requestId")
                        .or_else(|| p.get("id"))
                        .and_then(Value::as_str)
                        != Some(request_id.as_str())
                });
                let resolved = log.pending_permissions.len() < before;
                log.events.push(json!({
                    "type": "audit",
                    "timestamp": now_rfc3339(),
                    "action": "permission_reply",
                    "details": {
                        "requestId": request_id,
                        "reply": reply,
                        "feedback": feedback,
                        "resolved": resolved,
                    }
                }));
                store.save_dispatch_events_async(&job_id, log).await?;
                Ok(json!({ "resolved": resolved }))
            }
        });
    }

    // 8. dispatch_append
    {
        let store = Arc::clone(&store);
        router.register("dispatch_append", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let job_id = require_str(req, &["jobId", "job_id"], "jobId")?;
                if let Some(receipt) =
                    dispatch_runtime::forward_remote(&store, &job_id, "append", req)
                        .await
                        .map_err(|e| format!("{e:#}"))?
                {
                    return Ok(receipt);
                }
                let content = require_str(req, &["content"], "content")?;
                let message_id = extract_str(req, &["messageId", "message_id"])
                    .map(str::to_string)
                    .unwrap_or_else(|| Uuid::new_v4().to_string());
                let exists = store
                    .dispatch_jobs
                    .lock()
                    .await
                    .iter()
                    .any(|j| j.job_id == job_id);
                if !exists {
                    return Err(format!("Dispatch job '{job_id}' not found"));
                }
                let mut log = store.load_dispatch_events_async(&job_id).await;
                log.events.push(json!({
                    "type": "audit",
                    "timestamp": now_rfc3339(),
                    "action": "append_message",
                    "details": {
                        "messageId": message_id,
                        "content": content,
                    }
                }));
                store.save_dispatch_events_async(&job_id, log).await?;
                Ok(json!({ "accepted": true, "messageId": message_id }))
            }
        });
    }

    // 9. dispatch_continue
    {
        let store = Arc::clone(&store);
        router.register("dispatch_continue", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let job_id = require_str(req, &["jobId", "job_id"], "jobId")?;
                if let Some(receipt) = dispatch_runtime::forward_remote(&store, &job_id, "continue", req)
                    .await.map_err(|e| format!("{e:#}"))? {
                    return Ok(receipt);
                }
                let turn_id = require_str(req, &["turnId", "turn_id"], "turnId")?;
                let prompt = require_str(req, &["prompt"], "prompt")?;
                let now = now_rfc3339();
                let session_id = {
                    let mut jobs = store.dispatch_jobs.lock().await;
                    let job = jobs
                        .iter_mut()
                        .find(|j| j.job_id == job_id)
                        .ok_or_else(|| format!("Dispatch job '{job_id}' not found"))?;
                    if let Some(model) = extract_str(req, &["model"]) {
                        job.model = Some(model.to_string());
                    }
                    if let Some(preset) = extract_str(req, &["reasoningPreset", "reasoning_preset"]) {
                        job.reasoning_preset = if preset == "auto" {
                            None
                        } else {
                            Some(preset.to_string())
                        };
                    }
                    if let Some(policy) = extract_str(req, &["approvalPolicy", "approval_policy"]) {
                        job.approval_policy = Some(policy.to_string());
                    }
                    job.last_state = "queued".to_string();
                    job.updated_at = now.clone();
                    job.session_id.clone()
                };
                store.persist_dispatch_jobs().await?;

                let mut log = store.load_dispatch_events_async(&job_id).await;
                log.events.push(json!({
                    "type": "audit",
                    "timestamp": now.clone(),
                    "action": "continue_turn",
                    "details": { "turnId": turn_id, "promptPreview": prompt.chars().take(120).collect::<String>() }
                }));
                log.events.push(json!({
                    "type": "jobState",
                    "timestamp": now,
                    "state": "queued",
                }));
                store.save_dispatch_events_async(&job_id, log).await?;

                events.emit(
                    DISPATCH_JOB_UPDATED_EVENT,
                    json!({ "jobId": job_id, "state": "queued" }),
                );
                Ok(json!({
                    "accepted": true,
                    "jobId": job_id,
                    "sessionId": session_id,
                    "turnId": turn_id,
                    "state": "queued",
                }))
            }
        });
    }

    // 10. dispatch_query
    {
        let store = Arc::clone(&store);
        router.register("dispatch_query", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let job_id = require_str(req, &["jobId", "job_id"], "jobId")?;
                let kind = require_str(req, &["kind"], "kind")?;
                if matches!(kind.as_str(), "readFile" | "readFileChunk") {
                    let relative = require_str(req, &["filePath", "file_path"], "filePath")?;
                    flint_host_paths::confined::validate_relative(Path::new(&relative))
                        .map_err(|e| e.to_string())?;
                }
                if let Some(receipt) =
                    dispatch_runtime::forward_remote(&store, &job_id, "query", req)
                        .await
                        .map_err(|e| format!("{e:#}"))?
                {
                    return Ok(receipt);
                }
                let job = {
                    let jobs = store.dispatch_jobs.lock().await;
                    jobs.iter()
                        .find(|j| j.job_id == job_id)
                        .cloned()
                        .ok_or_else(|| format!("Dispatch job '{job_id}' not found"))?
                };

                match kind.as_str() {
                    "usageReport" => Ok(json!({
                        "kind": "usageReport",
                        "report": {
                            "totalTokens": 0,
                            "promptTokens": 0,
                            "completionTokens": 0,
                            "turns": 0,
                        }
                    })),
                    "readFile" => {
                        let file_path = require_str(req, &["filePath", "file_path"], "filePath")?;
                        let (root, rel) = (job.workspace_path.clone(), file_path.clone());
                        let content = tokio::task::spawn_blocking(move || {
                            std::io::read_to_string(task_resource(&root, &rel)?)
                                .map_err(|e| e.to_string())
                        })
                        .await
                        .map_err(|err| format!("Dispatch readFile task failed: {err}"))??;
                        Ok(json!({
                            "kind": "readFile",
                            "jobId": job.job_id,
                            "sessionId": job.session_id,
                            "filePath": file_path,
                            "content": content,
                        }))
                    }
                    "readFileChunk" => {
                        let file_path = require_str(req, &["filePath", "file_path"], "filePath")?;
                        let chunk = req.get("fileChunk").unwrap_or(&Value::Null);
                        let offset =
                            chunk.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
                        let limit = chunk
                            .get("limit")
                            .and_then(Value::as_u64)
                            .unwrap_or(65_536)
                            .min(4 * 1024 * 1024) as usize;
                        let (root, rel) = (job.workspace_path.clone(), file_path.clone());
                        let bytes = tokio::task::spawn_blocking(move || {
                            let mut bytes = Vec::new();
                            std::io::Read::read_to_end(
                                &mut task_resource(&root, &rel)?,
                                &mut bytes,
                            )
                            .map_err(|e| e.to_string())?;
                            Ok::<_, String>(bytes)
                        })
                        .await
                        .map_err(|err| format!("Dispatch readFileChunk task failed: {err}"))??;
                        let total_size = bytes.len();
                        let start = offset.min(total_size);
                        let end = start.saturating_add(limit).min(total_size);
                        let slice = &bytes[start..end];
                        let revision = sha256_hex(&bytes);
                        let name = Path::new(&file_path)
                            .file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or(&file_path)
                            .to_string();
                        Ok(json!({
                            "kind": "readFileChunk",
                            "jobId": job.job_id,
                            "sessionId": job.session_id,
                            "filePath": file_path,
                            "name": name,
                            "mimeType": "application/octet-stream",
                            "totalSize": total_size,
                            "offset": start,
                            "chunkSize": slice.len(),
                            "contentBase64": base64_encode(slice),
                            "revision": revision,
                        }))
                    }
                    other => Err(format!("Unsupported dispatch query kind: '{other}'")),
                }
            }
        });
    }

    // 11. dispatch_load_transcript
    {
        let store = Arc::clone(&store);
        router.register("dispatch_load_transcript", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let job_id = require_str(req, &["jobId", "job_id"], "jobId")?;
                let path = store.dispatch_transcript_path(&job_id);
                if !path.is_file() {
                    return Ok(Value::Null);
                }
                let raw = fs::read_to_string(&path)
                    .map_err(|err| format!("Failed to read dispatch transcript: {err}"))?;
                let val: Value = serde_json::from_str(&raw)
                    .map_err(|err| format!("Corrupt dispatch transcript: {err}"))?;
                Ok(val)
            }
        });
    }

    // 12. dispatch_save_transcript
    {
        let store = Arc::clone(&store);
        router.register("dispatch_save_transcript", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let job_id = require_str(req, &["jobId", "job_id"], "jobId")?;
                let path = store.dispatch_transcript_path(&job_id);
                let transcript = req.get("transcript").cloned().unwrap_or(Value::Null);
                if transcript.is_null() {
                    if path.exists() {
                        let _ = fs::remove_file(&path);
                    }
                    return Ok(Value::Bool(true));
                }
                let serialized = serde_json::to_vec(&transcript)
                    .map_err(|err| format!("Failed to serialize transcript: {err}"))?;
                if serialized.len() > DISPATCH_TRANSCRIPT_MAX_BYTES {
                    return Ok(Value::Bool(false));
                }
                atomic_write_json(&path, &transcript)?;
                Ok(Value::Bool(true))
            }
        });
    }
}

// ============================================================================
// Section 4: Voice Input & Vocabulary (11 commands)
// ============================================================================

fn register_voice_commands(router: &mut DaemonRouter, store: Arc<RemoteSparkVoiceStore>) {
    // 1. flint_voice_get_catalog
    {
        let store = Arc::clone(&store);
        router.register("flint_voice_get_catalog", move |_params, _events| {
            let store = Arc::clone(&store);
            async move { to_json_value(store.voice_runtime.get_catalog().await) }
        });
    }

    // 2. flint_voice_prepare_model
    {
        let store = Arc::clone(&store);
        router.register("flint_voice_prepare_model", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let model_id = require_str(req, &["modelId", "model_id"], "modelId")?;
                let source = extract_str(req, &["downloadSource", "download_source"]);
                let state = store
                    .voice_runtime
                    .start_prepare_model(&model_id, source, events)
                    .await?;
                to_json_value(state)
            }
        });
    }

    // 3. flint_voice_cancel_download
    {
        let store = Arc::clone(&store);
        router.register("flint_voice_cancel_download", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let model_id = require_str(req, &["modelId", "model_id"], "modelId")?;
                store
                    .voice_runtime
                    .cancel_download(&model_id, &events)
                    .await?;
                Ok(Value::Null)
            }
        });
    }

    // 4. flint_voice_remove_model
    {
        let store = Arc::clone(&store);
        router.register("flint_voice_remove_model", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let model_id = require_str(req, &["modelId", "model_id"], "modelId")?;
                store.voice_runtime.remove_model(&model_id, &events).await?;
                Ok(Value::Null)
            }
        });
    }

    // 5. flint_voice_transcribe
    {
        let store = Arc::clone(&store);
        router.register("flint_voice_transcribe", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let wav_base64 = require_str(req, &["wavBase64", "wav_base64"], "wavBase64")?;
                let provider = extract_str(req, &["provider"]);
                let model_id = extract_str(req, &["modelId", "model_id"]);
                let language = extract_str(req, &["language"]);
                let vocab: Vec<VoiceVocabTerm> = store
                    .load_voice_vocab()
                    .terms
                    .into_iter()
                    .map(|e| VoiceVocabTerm {
                        term: e.term,
                        aliases: e.aliases,
                    })
                    .collect();
                let resp = store
                    .voice_runtime
                    .transcribe(&wav_base64, provider, model_id, language, &vocab)
                    .await?;
                to_json_value(resp)
            }
        });
    }

    // 6. flint_voice_test_cloud
    {
        let store = Arc::clone(&store);
        router.register("flint_voice_test_cloud", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let base_url = extract_str(req, &["baseUrl", "base_url"]).unwrap_or("");
                let api_key = extract_str(req, &["apiKey", "api_key"]).unwrap_or("");
                let provider = extract_str(req, &["provider"]);
                let model_id = extract_str(req, &["modelId", "model_id"]);
                let resp = store
                    .voice_runtime
                    .test_cloud(base_url, api_key, provider, model_id)
                    .await;
                to_json_value(resp)
            }
        });
    }

    // 7. flint_voice_correct
    {
        let store = Arc::clone(&store);
        router.register("flint_voice_correct", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let started = Instant::now();
                let req = unwrap_request(&params);
                let text = extract_str(req, &["text"]).unwrap_or("").to_string();
                let model_name = extract_str(req, &["modelId", "model_id"])
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("vocabulary-rules")
                    .to_string();
                let vocab = store.load_voice_vocab();
                let mut current = text;
                let mut changes = Vec::new();

                for entry in &vocab.terms {
                    for alias in &entry.aliases {
                        let (next, changed) =
                            replace_case_insensitive(&current, alias, &entry.term);
                        if changed {
                            current = next;
                            changes.push(VoiceCorrectionChange {
                                from: alias.clone(),
                                to: entry.term.clone(),
                                in_vocabulary: true,
                            });
                        }
                    }
                }

                to_json_value(VoiceCorrectResponse {
                    text: current,
                    changes,
                    model_name,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                })
            }
        });
    }

    // 8. flint_voice_vocab_list
    {
        let store = Arc::clone(&store);
        router.register("flint_voice_vocab_list", move |_params, _events| {
            let store = Arc::clone(&store);
            async move { to_json_value(store.load_voice_vocab()) }
        });
    }

    // 9. flint_voice_vocab_add
    {
        let store = Arc::clone(&store);
        router.register("flint_voice_vocab_add", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let raw_entries = req
                    .get("entries")
                    .and_then(Value::as_array)
                    .ok_or_else(|| "Missing 'entries' array parameter".to_string())?;

                let mut snapshot = store.load_voice_vocab();
                let mut added = 0usize;
                let mut merged = 0usize;

                for item in raw_entries {
                    let Some(raw_term) = item.get("term").and_then(Value::as_str) else {
                        continue;
                    };
                    let Some(term) = normalize_vocab_term(raw_term) else {
                        continue;
                    };
                    let raw_aliases: Vec<String> = item
                        .get("aliases")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .map(str::to_string)
                                .collect()
                        })
                        .unwrap_or_default();
                    let source = item
                        .get("source")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("manual")
                        .to_string();

                    let key = term.to_ascii_lowercase();
                    let aliases = normalize_vocab_aliases(&raw_aliases, &key);

                    if let Some(existing) = snapshot
                        .terms
                        .iter_mut()
                        .find(|e| e.term.to_ascii_lowercase() == key)
                    {
                        let mut changed = false;
                        for alias in aliases {
                            let alias_key = alias.to_ascii_lowercase();
                            if !existing
                                .aliases
                                .iter()
                                .any(|a| a.to_ascii_lowercase() == alias_key)
                                && existing.aliases.len() < VOICE_MAX_ALIASES
                            {
                                existing.aliases.push(alias);
                                changed = true;
                            }
                        }
                        if changed {
                            merged += 1;
                        }
                    } else if snapshot.terms.len() < VOICE_MAX_TERMS {
                        snapshot.terms.push(VoiceVocabularyEntry {
                            term,
                            aliases,
                            source,
                            added_at: now_rfc3339(),
                        });
                        added += 1;
                    }
                }

                store.save_voice_vocab(&snapshot.terms)?;
                to_json_value(VoiceVocabAddResponse {
                    vocabulary: snapshot,
                    added,
                    merged,
                })
            }
        });
    }

    // 10. flint_voice_vocab_remove
    {
        let store = Arc::clone(&store);
        router.register("flint_voice_vocab_remove", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let term = require_str(req, &["term"], "term")?;
                let key = term.to_ascii_lowercase();
                let mut snapshot = store.load_voice_vocab();
                snapshot
                    .terms
                    .retain(|entry| entry.term.to_ascii_lowercase() != key);
                store.save_voice_vocab(&snapshot.terms)?;
                to_json_value(snapshot)
            }
        });
    }

    // 11. flint_voice_vocab_scan_workspace
    {
        router.register(
            "flint_voice_vocab_scan_workspace",
            move |params, _events| async move {
                let req = unwrap_request(&params);
                let workspace_path =
                    require_str(req, &["workspacePath", "workspace_path"], "workspacePath")?;
                let limit = req
                    .get("limit")
                    .and_then(Value::as_u64)
                    .unwrap_or(24)
                    .clamp(1, 200) as usize;
                let terms = scan_workspace_vocab_terms(Path::new(&workspace_path), limit);
                Ok(json!({ "terms": terms }))
            },
        );
    }
}

// ============================================================================
// Section 5: Spark Apps / Runtime / Agent / PiP / Export (26 commands)
// ============================================================================

fn validate_snapshot_names<'a>(paths: impl Iterator<Item = &'a str>) -> Result<(), String> {
    flint_spark_runtime::snapshots::validate_snapshot_names(paths).map_err(|e| e.to_string())
}

fn snapshot_metadata(
    dir: &Path,
    spark_id: &str,
    version_id: &str,
) -> Result<SparkSnapshotVersion, String> {
    let bytes = read_snapshot_file(dir, "meta.json")?;
    let ver: SparkSnapshotVersion = serde_json::from_slice(&bytes)
        .map_err(|err| format!("Corrupt Spark snapshot '{version_id}': {err}"))?;
    if ver.spark_id != spark_id || ver.version_id != version_id {
        return Err(format!(
            "Snapshot '{version_id}' identity does not match its directory"
        ));
    }
    Ok(ver)
}

fn visit_snapshot_versions(
    spark_dir: &Path,
    spark_id: &str,
    mut visit: impl FnMut(SparkSnapshotVersion),
) -> Result<(), String> {
    let (root, meta) = snapshot_entry(spark_dir, "snapshots")?;
    if meta.is_none() {
        return Ok(());
    }
    for entry in fs::read_dir(&root).map_err(|err| format!("Cannot list Spark snapshots: {err}"))? {
        let name = entry
            .map_err(|err| format!("Cannot list Spark snapshots: {err}"))?
            .file_name();
        let Some(name) = name.to_str() else { continue };
        let (dir, meta) = snapshot_entry(&root, name)?;
        if meta.is_some_and(|m| m.is_dir()) && snapshot_entry(&dir, "meta.json")?.1.is_some() {
            visit(snapshot_metadata(&dir, spark_id, name)?);
        }
    }
    Ok(())
}

fn capture_spark_snapshot_impl(
    spark_dir: &Path,
    spark_id: &str,
    reason: &str,
) -> Result<SparkSnapshotVersion, String> {
    let mut existing_rev = 0u32;
    visit_snapshot_versions(spark_dir, spark_id, |ver| {
        existing_rev = existing_rev.max(ver.revision)
    })?;
    let revision = existing_rev
        .checked_add(1)
        .ok_or("Spark snapshot revision overflow")?;
    let version_id = format!("v{revision}-{}", &Uuid::new_v4().simple().to_string()[..8]);
    let mut omitted = Vec::new();
    let collected = collect_spark_files(spark_dir, &mut omitted)?;
    validate_snapshot_names(collected.iter().map(String::as_str))?;

    let (snapshots_dir, meta) = snapshot_entry(spark_dir, "snapshots")?;
    if meta.is_none() {
        fs::create_dir(&snapshots_dir)
            .map_err(|err| format!("Cannot create snapshots directory: {err}"))?;
    }
    let (snap_dir, _) = snapshot_entry(&snapshots_dir, &version_id)?;
    // Never merge into an existing (even partially populated) version.
    fs::create_dir(&snap_dir)
        .map_err(|err| format!("Cannot create snapshot '{version_id}': {err}"))?;
    let (files_dir, _) = snapshot_entry(&snap_dir, "files")?;
    fs::create_dir(&files_dir)
        .map_err(|err| format!("Cannot create snapshot files directory: {err}"))?;

    let mut files = Vec::with_capacity(collected.len());
    let mut total_bytes = 0u64;
    let mut hash_input = String::new();
    for rel in collected {
        let data = read_snapshot_file(spark_dir, &rel)?;
        let bytes = data.len() as u64;
        let digest = sha256_hex(&data);
        let (dest, _) = snapshot_entry(&files_dir, &rel)?;
        flint_spark_runtime::snapshots::write_snapshot_bytes(&dest, &data)
            .map_err(|e| e.to_string())?;
        total_bytes = total_bytes.saturating_add(bytes);
        hash_input.push_str(&rel);
        hash_input.push(':');
        hash_input.push_str(&digest);
        hash_input.push('\n');
        files.push(SparkSnapshotFile {
            path: rel,
            sha256: digest,
            bytes,
            mode: 0o644,
        });
    }

    let version = SparkSnapshotVersion {
        version_id: version_id.clone(),
        spark_id: spark_id.to_string(),
        revision,
        reason: reason.to_string(),
        content_hash: sha256_hex(hash_input.as_bytes()),
        created_at_ms: now_ms(),
        files,
        omitted,
        total_bytes,
    };
    // Publish metadata last; listing ignores interrupted captures without it.
    let (meta_path, _) = snapshot_entry(&snap_dir, "meta.json")?;
    let meta = serde_json::to_vec_pretty(&version).map_err(|e| e.to_string())?;
    flint_spark_runtime::snapshots::write_snapshot_bytes(&meta_path, &meta)
        .map_err(|e| e.to_string())?;
    Ok(version)
}

fn rollback_spark_snapshot_impl(
    boundary: &Path,
    spark_id: &str,
    version_id: &str,
) -> Result<SparkRollbackResult, String> {
    let spark_dir = snapshot_spark_root(boundary, spark_id)?;
    if version_id.contains('/') {
        return Err(format!("Invalid snapshot version id: '{version_id}'"));
    }
    let snapshots = snapshot_directory(&spark_dir, "snapshots")?;
    let target_dir = snapshot_directory(&snapshots, version_id)?;
    let target = snapshot_metadata(&target_dir, spark_id, version_id)?;
    let files_root = snapshot_directory(&target_dir, "files")?;
    validate_snapshot_names(target.files.iter().map(|file| file.path.as_str()))?;

    // Old snapshots may name private files. Never read, restore or
    // remove those, even if their copies are still in the snapshot.
    let mut payloads = Vec::new();
    for file in target.files {
        if excluded_snapshot_path(&file.path) {
            continue;
        }
        let bytes = read_snapshot_file(&files_root, &file.path)?;
        if file.bytes != bytes.len() as u64 || file.sha256 != sha256_hex(&bytes) {
            return Err(format!("Snapshot content mismatch for '{}'", file.path));
        }
        payloads.push((file.path, bytes, 0o100644));
    }

    let safety =
        capture_spark_snapshot_impl(&spark_dir, spark_id, &format!("pre-rollback:{version_id}"))?;
    let (restored_files, removed_files) = flint_spark_runtime::snapshots::restore_snapshot_files(
        &spark_dir,
        safety.files.into_iter().map(|file| file.path),
        payloads,
        excluded_snapshot_path,
    )
    .map_err(|err| err.to_string())?;
    Ok(SparkRollbackResult {
        spark_id: spark_id.to_owned(),
        target_version_id: version_id.to_owned(),
        safety_version_id: safety.version_id,
        restored_files,
        removed_files,
    })
}

fn export_spark_bundle_impl(
    boundary: &Path,
    manifest: SparkManifest,
    archive_path: String,
) -> Result<SparkBundleExportResult, String> {
    let spark_dir = snapshot_spark_root(boundary, &manifest.id)?;
    let mut stripped_paths = Vec::new();
    let collected = collect_spark_files(&spark_dir, &mut stripped_paths)?;
    validate_snapshot_names(collected.iter().map(String::as_str))?;
    let mut archive_files = Vec::new();
    let mut total_bytes = 0u64;
    for rel in collected {
        let data = read_snapshot_file(&spark_dir, &rel)?;
        let bytes = data.len() as u64;
        total_bytes = total_bytes.saturating_add(bytes);
        archive_files.push(SparkBundleArchiveFile {
            path: rel,
            sha256: Some(sha256_hex(&data)),
            content_base64: base64_encode(&data),
            bytes,
            mode: 0o644,
        });
    }

    let file_count = archive_files.len();
    let archive = SparkBundleArchive {
        format_version: 1,
        manifest: manifest.clone(),
        files: archive_files,
    };
    let bytes = serde_json::to_vec_pretty(&archive)
        .map_err(|err| format!("Failed to encode spark bundle: {err}"))?;
    let archive_sha256 = sha256_hex(&bytes);
    flint_spark_runtime::snapshots::write_snapshot_bytes(Path::new(&archive_path), &bytes)
        .map_err(|err| format!("Failed to write bundle '{archive_path}': {err}"))?;

    Ok(SparkBundleExportResult {
        archive_path,
        archive_sha256,
        manifest,
        file_count,
        total_bytes,
        stripped_paths,
        warnings: Vec::new(),
    })
}

#[cfg(all(test, any(unix, windows)))]
mod snapshot_link_tests {
    use super::*;

    fn link_dir(target: &Path, link: &Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let output = std::process::Command::new("powershell.exe")
                .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
                .args(["-NoProfile", "-NonInteractive", "-Command",
                    "New-Item -ItemType Junction -Path $env:TEST_LINK -Target $env:TEST_TARGET -ErrorAction Stop | Out-Null"])
                .env("TEST_LINK", link).env("TEST_TARGET", target).output().unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
    }

    fn unlink_dir(link: &Path) {
        #[cfg(unix)]
        fs::remove_file(link).unwrap();
        #[cfg(windows)]
        fs::remove_dir(link).unwrap();
    }

    #[test]
    fn capture_export_and_rollback_do_not_cross_links() {
        // Both sides of every link (including the archive destination) are
        // under a fresh temp directory, never the configured product roots.
        let tmp = std::env::temp_dir().join(format!("spark-link-test-{}", Uuid::new_v4()));
        fs::create_dir(&tmp).unwrap();
        let boundary = tmp.join("sparks");
        let spark = boundary.join("demo");
        let outside = tmp.join("outside");
        fs::create_dir_all(spark.join("src")).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("note"), b"outside sentinel").unwrap();
        fs::write(spark.join("src/note"), b"source").unwrap();
        fs::write(spark.join("storage.json"), b"private").unwrap();
        link_dir(&outside, &spark.join("attached"));
        let root = snapshot_spark_root(&boundary, "demo").unwrap();
        let snapshot = capture_spark_snapshot_impl(&root, "demo", "test").unwrap();
        let version = &snapshot.version_id;
        let files = spark.join("snapshots").join(version).join("files");
        assert_eq!(snapshot.files.len(), 1);
        assert_eq!(snapshot.files[0].path, "src/note");
        assert!(snapshot.omitted.iter().any(|p| p == "attached"));
        assert_eq!(fs::read(files.join("src/note")).unwrap(), b"source");
        assert!(!files.join("attached").exists());
        let manifest: SparkManifest = serde_json::from_value(serde_json::json!({
            "formatVersion":1, "kind":"spark", "id":"demo", "name":"Demo", "version":"1",
            "entry":"src/note", "permissions":[]
        }))
        .unwrap();
        let export = |path: &Path| {
            export_spark_bundle_impl(&boundary, manifest.clone(), path.to_str().unwrap().into())
        };
        let archive = tmp.join("bundle.spark");
        fs::hard_link(outside.join("note"), &archive).unwrap();
        let exported = export(&archive).unwrap();
        assert!(exported.stripped_paths.iter().any(|p| p == "attached"));
        let bundle: SparkBundleArchive =
            serde_json::from_slice(&fs::read(&archive).unwrap()).unwrap();
        assert_eq!(bundle.files.len(), 1);
        assert_eq!(bundle.files[0].path, "src/note");
        assert_eq!(bundle.files[0].content_base64, base64_encode(b"source"));
        assert!(export(&spark.join("attached/note")).is_err());
        assert!(export(&spark.join("attached/new/bundle")).is_err());
        assert!(!outside.join("new").exists());
        #[cfg(unix)]
        {
            let leaf = tmp.join("leaf");
            std::os::unix::fs::symlink(outside.join("note"), &leaf).unwrap();
            assert!(export(&leaf).is_err());
        }

        let extra = spark.join("a-extra");
        fs::write(&extra, b"keep until success").unwrap();
        fs::write(spark.join("src/note"), b"edited").unwrap();
        let rollback = || rollback_spark_snapshot_impl(&boundary, "demo", version);
        // A linked payload directory is invalid even if it supplies *exactly*
        // the expected bytes. No earlier deletion or restoration may run.
        let copied = files.join("src");
        fs::rename(&copied, tmp.join("saved-copy")).unwrap();
        let forged = tmp.join("forged");
        fs::create_dir(&forged).unwrap();
        fs::write(forged.join("note"), b"source").unwrap();
        link_dir(&forged, &copied);
        assert!(rollback().is_err());
        assert_eq!(fs::read(&extra).unwrap(), b"keep until success");
        assert_eq!(fs::read(spark.join("src/note")).unwrap(), b"edited");
        unlink_dir(&copied);
        fs::rename(tmp.join("saved-copy"), &copied).unwrap();
        fs::rename(spark.join("src"), tmp.join("saved-src")).unwrap();
        link_dir(&outside, &spark.join("src"));
        assert!(rollback().is_err());
        assert_eq!(fs::read(&extra).unwrap(), b"keep until success");
        assert_eq!(fs::read(outside.join("note")).unwrap(), b"outside sentinel");
        unlink_dir(&spark.join("src"));
        fs::rename(tmp.join("saved-src"), spark.join("src")).unwrap();
        // A hard-linked live destination must be replaced, not truncated.
        fs::remove_file(spark.join("src/note")).unwrap();
        fs::hard_link(outside.join("note"), spark.join("src/note")).unwrap();
        let restored = rollback().unwrap();
        assert_eq!(restored.removed_files, ["a-extra"]);
        assert_eq!(fs::read(spark.join("src/note")).unwrap(), b"source");
        assert_eq!(fs::read(spark.join("storage.json")).unwrap(), b"private");
        assert_eq!(fs::read(outside.join("note")).unwrap(), b"outside sentinel");
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 1);
        unlink_dir(&spark.join("attached"));
        fs::remove_dir_all(tmp).unwrap();
    }
}

fn register_spark_commands(router: &mut DaemonRouter, store: Arc<RemoteSparkVoiceStore>) {
    // 1. flint_spark_get
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_get", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id =
                    require_str(req, &["sparkId", "spark_id", "appId", "id"], "sparkId")?;
                let _lock = store.lock_spark(&spark_id).await;
                let record = store.load_spark_record(&spark_id)?;
                to_json_value(record)
            }
        });
    }

    // 2. flint_spark_create
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_create", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let name = require_str(req, &["name"], "name")?;
                let description = extract_str(req, &["description"]).unwrap_or("").to_string();
                let icon = extract_str(req, &["icon"])
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("sparkles")
                    .to_string();
                let category = extract_str(req, &["category"])
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("utility")
                    .to_string();
                let tags: Vec<String> = req
                    .get("tags")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                let source: SparkSource = req
                    .get("source")
                    .cloned()
                    .map(serde_json::from_value)
                    .transpose()
                    .map_err(|err| format!("Invalid spark source: {err}"))?
                    .unwrap_or_default();
                let permissions = req.get("permissions").cloned().unwrap_or_else(|| json!({}));
                let chrome = req.get("chrome").cloned();
                let spark_surfaces =
                    match req
                        .get("spark_surfaces")
                        .or_else(|| req.get("sparkSurfaces"))
                    {
                        None | Some(Value::Null) => None,
                        Some(raw) => {
                            let parsed: flint_spark_runtime::SparkSurfaceManifest =
                                serde_json::from_value(raw.clone())
                                    .map_err(|err| format!("Invalid spark_surfaces: {err}"))?;
                            parsed.validate()?;
                            Some(serde_json::to_value(&parsed).map_err(|err| {
                                format!("Failed to serialize spark_surfaces: {err}")
                            })?)
                        }
                    };
                let ai_context = req
                    .get("ai_context")
                    .or_else(|| req.get("aiContext"))
                    .cloned();

                let id = extract_str(req, &["id", "sparkId", "spark_id"])
                    .filter(|s| validate_spark_id(s))
                    .map(str::to_string)
                    .unwrap_or_else(|| slugify_spark_id(&name));
                let _lock = store.lock_spark(&id).await;
                let now = now_ms();
                let content_hash = compute_spark_content_hash(&source);
                let mut record = SparkRecord {
                    id: id.clone(),
                    name,
                    description,
                    icon,
                    category,
                    tags,
                    version: 1,
                    created_at: now,
                    updated_at: now,
                    permissions,
                    chrome,
                    runtime: Some(SparkRuntimeState {
                        source_revision: "rev-1".to_string(),
                        content_hash,
                        deps_revision: "deps-1".to_string(),
                        deps_dirty: false,
                        worker_restart_required: false,
                        ui_recompile_required: false,
                    }),
                    runtime_profile: Some("compatibility".to_string()),
                    i18n: None,
                    display_name: None,
                    spark_surfaces,
                    source,
                    compiled_html: String::new(),
                    ai_context,
                };
                record.compiled_html = record.compile_for_install(&store.spark_dir(&id)?)?;
                store.save_spark_record(&record)?;
                let payload = json!({ "id": id, "sparkId": id, "action": "created" });
                events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                events.emit(SPARK_CREATED_EVENT, payload);
                to_json_value(record)
            }
        });
    }

    // 3. flint_spark_update
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_update", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id", "id"], "sparkId")?;
                let _lock = store.lock_spark(&spark_id).await;
                let mut record = store.load_spark_record(&spark_id)?;

                if req.get("source").is_some() || req.get("permissions").is_some() {
                    record.require_authoring_install()?;
                }
                if let Some(name) = extract_str(req, &["name"]) {
                    record.name = name.to_string();
                }
                if let Some(desc) = extract_str(req, &["description"]) {
                    record.description = desc.to_string();
                }
                if let Some(icon) = extract_str(req, &["icon"]) {
                    record.icon = icon.to_string();
                }
                if let Some(cat) = extract_str(req, &["category"]) {
                    record.category = cat.to_string();
                }
                if let Some(tags) = req.get("tags").and_then(Value::as_array) {
                    record.tags = tags
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect();
                }
                if let Some(src_val) = req.get("source") {
                    record.source = serde_json::from_value(src_val.clone())
                        .map_err(|err| format!("Invalid spark source: {err}"))?;
                }
                if let Some(perms) = req.get("permissions") {
                    record.permissions = perms.clone();
                }
                if let Some(chrome) = req.get("chrome") {
                    record.chrome = Some(chrome.clone());
                }
                if let Some(raw_surfaces) = req
                    .get("spark_surfaces")
                    .or_else(|| req.get("sparkSurfaces"))
                {
                    if raw_surfaces.is_null() {
                        record.spark_surfaces = None;
                    } else {
                        let parsed: flint_spark_runtime::SparkSurfaceManifest =
                            serde_json::from_value(raw_surfaces.clone())
                                .map_err(|err| format!("Invalid spark_surfaces: {err}"))?;
                        parsed.validate()?;
                        record.spark_surfaces =
                            Some(serde_json::to_value(&parsed).map_err(|err| {
                                format!("Failed to serialize spark_surfaces: {err}")
                            })?);
                    }
                }

                let source_or_perms_changed =
                    req.get("source").is_some() || req.get("permissions").is_some();
                record.version = record.version.saturating_add(1);
                record.updated_at = now_ms();
                record.compiled_html = record.compile_for_install(&store.spark_dir(&spark_id)?)?;
                let hash = compute_spark_content_hash(&record.source);
                record.runtime = Some(SparkRuntimeState {
                    source_revision: format!("rev-{}", record.version),
                    content_hash: hash,
                    deps_revision: format!("deps-{}", record.version),
                    deps_dirty: false,
                    worker_restart_required: source_or_perms_changed,
                    ui_recompile_required: false,
                });

                store.save_spark_record(&record)?;
                drop(_lock);
                if source_or_perms_changed {
                    let _ = store
                        .spark_runtime
                        .worker_stop(&spark_id, "pending-restart", &events)
                        .await;
                }
                let payload = json!({ "id": spark_id, "sparkId": spark_id, "action": "updated" });
                events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                events.emit(SPARK_UPDATED_EVENT, payload);
                to_json_value(record)
            }
        });
    }

    // 4. flint_spark_delete
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_delete", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id", "id"], "sparkId")?;
                store.spark_runtime.cancel_spark_streams(&spark_id);
                let _ = store.spark_bus.cancel_all_for_spark(&spark_id).await;
                let _ = store
                    .spark_runtime
                    .worker_stop(&spark_id, "spark-deleted", &events)
                    .await;
                let _lock = store.lock_spark(&spark_id).await;
                let dir = store.spark_dir(&spark_id)?;
                store
                    .spark_db
                    .close(&spark_id)
                    .map_err(|err| err.to_string())?;
                if dir.exists() {
                    fs::remove_dir_all(&dir)
                        .map_err(|err| format!("Failed to delete spark '{spark_id}': {err}"))?;
                }
                let payload = json!({ "id": spark_id, "sparkId": spark_id, "action": "deleted" });
                events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                events.emit(SPARK_DELETED_EVENT, payload);
                Ok(Value::Null)
            }
        });
    }

    // 5. flint_spark_manage
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_manage", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let op = require_str(req, &["op"], "op")?;
                match op.as_str() {
                    "runtimeStatus" => {
                        let status = store.spark_runtime.runtime_status().await;
                        to_json_value(status)
                    }
                    "rename" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let display_name = extract_str(req, &["displayName", "display_name"])
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string);
                        let _lock = store.lock_spark(&spark_id).await;
                        let mut record = store.load_spark_record(&spark_id)?;
                        record.display_name = display_name;
                        record.updated_at = now_ms();
                        store.save_spark_record(&record)?;
                        let payload =
                            json!({ "id": spark_id, "sparkId": spark_id, "action": "renamed" });
                        events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                        events.emit(SPARK_UPDATED_EVENT, payload);
                        Ok(record.to_meta_value())
                    }
                    "setIcon" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let icon = require_str(req, &["icon"], "icon")?;
                        let _lock = store.lock_spark(&spark_id).await;
                        let mut record = store.load_spark_record(&spark_id)?;
                        record.icon = icon;
                        record.updated_at = now_ms();
                        store.save_spark_record(&record)?;
                        let payload =
                            json!({ "id": spark_id, "sparkId": spark_id, "action": "iconUpdated" });
                        events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                        events.emit(SPARK_UPDATED_EVENT, payload);
                        Ok(record.to_meta_value())
                    }
                    "versions" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let _lock = store.lock_spark(&spark_id).await;
                        let versions_dir = store.spark_dir(&spark_id)?.join("versions");
                        let mut versions = Vec::new();
                        if let Ok(entries) = fs::read_dir(&versions_dir) {
                            for entry in entries.flatten() {
                                if let Some(stem) = entry.path().file_stem().and_then(|s| s.to_str())
                                {
                                    if let Ok(v) = stem.parse::<u32>() {
                                        versions.push(v);
                                    }
                                }
                            }
                        }
                        versions.sort_unstable();
                        to_json_value(versions)
                    }
                    "rollback" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let target_ver = req
                            .get("version")
                            .and_then(Value::as_u64)
                            .ok_or_else(|| "Missing 'version' parameter".to_string())?
                            as u32;
                        let _lock = store.lock_spark(&spark_id).await;
                        let ver_path = store
                            .spark_dir(&spark_id)?
                            .join("versions")
                            .join(format!("{target_ver}.json"));
                        let raw = fs::read_to_string(&ver_path).map_err(|err| {
                            format!("Spark '{spark_id}' version {target_ver} not found: {err}")
                        })?;
                        let mut restored: SparkRecord = serde_json::from_str(&raw)
                            .map_err(|err| format!("Failed to parse spark version: {err}"))?;
                        let current = store.load_spark_record(&spark_id)?;
                        current.require_authoring_install()?;
                        if restored.id != spark_id {
                            return Err("Spark version has inconsistent record identity".into());
                        }
                        restored.version = current.version.saturating_add(1);
                        restored.updated_at = now_ms();
                        restored.compiled_html =
                            restored.compile_for_install(&store.spark_dir(&spark_id)?)?;
                        store.save_spark_record(&restored)?;
                        drop(_lock);
                        let _ = store
                            .spark_runtime
                            .worker_stop(&spark_id, "pending-restart", &events)
                            .await;
                        let payload = json!({
                            "id": spark_id,
                            "sparkId": spark_id,
                            "action": "rolledBack",
                            "version": restored.version
                        });
                        events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                        events.emit(SPARK_UPDATED_EVENT, payload);
                        to_json_value(restored)
                    }
                    "grantWorkspace" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let _lock = store.lock_spark(&spark_id).await;
                        let mut record = store.load_spark_record(&spark_id)?;
                        if record.market_strict() && !store.spark_declared_permissions(&spark_id)?.contains(&SparkPermission::FlintWorkspace) {
                            return Err("Workspace access is outside this Spark's review".into());
                        }
                        if !record.permissions.is_object() {
                            record.permissions = json!({});
                        }
                        if let Some(obj) = record.permissions.as_object_mut() {
                            obj.insert("flint.workspace".to_string(), Value::Bool(true));
                        }
                        record.updated_at = now_ms();
                        store.save_spark_record(&record)?;
                        Ok(Value::Null)
                    }
                    "grantPath" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let grant_path = require_str(req, &["path"], "path")?;
                        let _lock = store.lock_spark(&spark_id).await;
                        let mut record = store.load_spark_record(&spark_id)?;
                        if record.market_strict() && !store.spark_declared_permissions(&spark_id)?.contains(&SparkPermission::Fs) {
                            return Err("Filesystem access is outside this Spark's review".into());
                        }
                        if !record.permissions.is_object() {
                            record.permissions = json!({});
                        }
                        if let Some(obj) = record.permissions.as_object_mut() {
                            let fs_obj = obj
                                .entry("fs".to_string())
                                .or_insert_with(|| json!({ "read": [], "write": [] }));
                            if let Some(arr) = fs_obj.as_object_mut().and_then(|o| {
                                o.entry("read".to_string())
                                    .or_insert_with(|| json!([]))
                                    .as_array_mut()
                            }) {
                                if !arr.iter().any(|v| v.as_str() == Some(grant_path.as_str())) {
                                    arr.push(Value::String(grant_path));
                                }
                            }
                        }
                        record.updated_at = now_ms();
                        store.save_spark_record(&record)?;
                        Ok(Value::Null)
                    }
                    "installDeps" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let (spark_dir, deps) = {
                            let _lock = store.lock_spark(&spark_id).await;
                            let record = store.load_spark_record(&spark_id)?;
                            record.require_authoring_install()?;
                            (
                                store.spark_dir(&spark_id)?,
                                RemoteSparkVoiceStore::parse_npm_dependencies(
                                    &record.source.npm_dependencies,
                                ),
                            )
                        };
                        let install = store
                            .spark_runtime
                            .worker_install_deps(&spark_id, &spark_dir, &deps)
                            .await?;
                        if install.success {
                            let _lock = store.lock_spark(&spark_id).await;
                            if let Ok(mut record) = store.load_spark_record(&spark_id) {
                                if let Some(rt) = record.runtime.as_mut() {
                                    rt.deps_dirty = false;
                                }
                                record.updated_at = now_ms();
                                let _ = store.save_spark_record(&record);
                            }
                            let payload = json!({
                                "id": spark_id,
                                "sparkId": spark_id,
                                "action": "deps-installed"
                            });
                            events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                            events.emit(SPARK_UPDATED_EVENT, payload);
                        }
                        to_json_value(install)
                    }
                    "recompile" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let _lock = store.lock_spark(&spark_id).await;
                        let mut record = store.load_spark_record(&spark_id)?;
                        record.compiled_html = record.compile_for_install(&store.spark_dir(&spark_id)?)?;
                        record.updated_at = now_ms();
                        store.save_spark_record(&record)?;
                        let payload =
                            json!({ "id": spark_id, "sparkId": spark_id, "action": "recompiled" });
                        events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                        events.emit(SPARK_RECOMPILED_EVENT, payload.clone());
                        events.emit(SPARK_UPDATED_EVENT, payload);
                        Ok(json!({ "success": true, "warnings": [] }))
                    }
                    "syncFromFs" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let _lock = store.lock_spark(&spark_id).await;
                        let mut record = store.load_spark_record(&spark_id)?;
                        record.require_authoring_install()?;
                        let src_dir = store.spark_dir(&spark_id)?.join("source");
                        if let Ok(html) = fs::read_to_string(src_dir.join("index.html")) {
                            record.source.html = html;
                        }
                        if let Ok(css) = fs::read_to_string(src_dir.join("style.css"))
                            .or_else(|_| fs::read_to_string(src_dir.join("styles.css")))
                        {
                            record.source.css = css;
                        }
                        if let Ok(ui_js) = fs::read_to_string(src_dir.join("ui.js")) {
                            record.source.ui_js = ui_js;
                        }
                        if let Ok(worker_js) = fs::read_to_string(src_dir.join("worker.js")) {
                            record.source.worker_js = worker_js;
                        }
                        record.compiled_html =
                            record.compile_for_install(&store.spark_dir(&spark_id)?)?;
                        record.updated_at = now_ms();
                        store.save_spark_record(&record)?;
                        drop(_lock);
                        let _ = store
                            .spark_runtime
                            .worker_stop(&spark_id, "pending-restart", &events)
                            .await;
                        let payload =
                            json!({ "id": spark_id, "sparkId": spark_id, "action": "synced" });
                        events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                        events.emit(SPARK_RECOMPILED_EVENT, payload.clone());
                        events.emit(SPARK_UPDATED_EVENT, payload);
                        to_json_value(record)
                    }
                    "importFromPath" => {
                        let import_path = require_str(req, &["path"], "path")?;
                        let src = Path::new(&import_path);
                        if !src.is_dir() {
                            return Err(format!("Spark import directory not found: '{import_path}'"));
                        }
                        let mut record: SparkRecord = if src.join("spark.json").is_file() {
                            let raw = fs::read_to_string(src.join("spark.json"))
                                .map_err(|err| format!("Failed to read spark.json: {err}"))?;
                            serde_json::from_str(&raw)
                                .map_err(|err| format!("Invalid spark.json: {err}"))?
                        } else {
                            let folder_name = src
                                .file_name()
                                .and_then(|n| n.to_str())
                                .unwrap_or("imported-spark")
                                .to_string();
                            let html = fs::read_to_string(src.join("source").join("index.html"))
                                .or_else(|_| fs::read_to_string(src.join("index.html")))
                                .unwrap_or_default();
                            let css = fs::read_to_string(src.join("source").join("styles.css"))
                                .or_else(|_| fs::read_to_string(src.join("styles.css")))
                                .unwrap_or_default();
                            let ui_js = fs::read_to_string(src.join("source").join("ui.js"))
                                .or_else(|_| fs::read_to_string(src.join("ui.js")))
                                .unwrap_or_default();
                            let worker_js = fs::read_to_string(src.join("source").join("worker.js"))
                                .or_else(|_| fs::read_to_string(src.join("worker.js")))
                                .unwrap_or_default();
                            let source = SparkSource {
                                html,
                                css,
                                ui_js,
                                esm_dependencies: Vec::new(),
                                worker_js,
                                npm_dependencies: Vec::new(),
                            };
                            let now = now_ms();
                            SparkRecord {
                                id: slugify_spark_id(&folder_name),
                                name: folder_name,
                                description: String::new(),
                                icon: default_spark_icon(),
                                category: default_spark_category(),
                                tags: Vec::new(),
                                version: 1,
                                created_at: now,
                                updated_at: now,
                                permissions: json!({}),
                                chrome: None,
                                runtime: None,
                                runtime_profile: Some("compatibility".to_string()),
                                i18n: None,
                                display_name: None,
                                spark_surfaces: None,
                                source,
                                compiled_html: String::new(),
                                ai_context: None,
                            }
                        };
                        if !validate_spark_id(&record.id) {
                            record.id = slugify_spark_id(&record.name);
                        }
                        let _lock = store.lock_spark(&record.id).await;
                        if record.compiled_html.is_empty() {
                            record.compiled_html =
                                record.compile_for_install(&store.spark_dir(&record.id)?)?;
                        }
                        store.save_spark_record(&record)?;
                        let payload = json!({
                            "id": record.id,
                            "sparkId": record.id,
                            "action": "imported"
                        });
                        events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                        events.emit(SPARK_CREATED_EVENT, payload);
                        to_json_value(record)
                    }
                    "customizationMetadata" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let path = store.spark_dir(&spark_id)?.join("customization.json");
                        if !path.is_file() {
                            return Ok(Value::Null);
                        }
                        let raw = fs::read_to_string(&path)
                            .map_err(|err| format!("Failed to read customization metadata: {err}"))?;
                        serde_json::from_str(&raw)
                            .map_err(|err| format!("Corrupt customization metadata: {err}"))
                    }
                    "declineBuiltinUpdate" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let builtin_version = req
                            .get("builtinVersion")
                            .or_else(|| req.get("builtin_version"))
                            .and_then(Value::as_u64)
                            .unwrap_or(1);
                        let source_hash = extract_str(req, &["sourceHash", "source_hash"])
                            .unwrap_or("")
                            .to_string();
                        let path = store.spark_dir(&spark_id)?.join("customization.json");
                        let mut meta: Value = fs::read_to_string(&path)
                            .ok()
                            .and_then(|raw| serde_json::from_str(&raw).ok())
                            .unwrap_or_else(|| {
                                json!({
                                    "origin": { "kind": "builtin", "builtin_id": spark_id, "builtin_version": builtin_version },
                                    "local_override": true,
                                    "declined_builtin_updates": [],
                                    "updated_at": now_ms(),
                                })
                            });
                        if let Some(arr) = meta
                            .as_object_mut()
                            .and_then(|o| o.entry("declined_builtin_updates".to_string()).or_insert_with(|| json!([])).as_array_mut())
                        {
                            arr.push(json!({
                                "builtin_version": builtin_version,
                                "source_hash": source_hash,
                                "declined_at": now_ms(),
                            }));
                        }
                        if let Some(o) = meta.as_object_mut() {
                            o.insert("updated_at".to_string(), json!(now_ms()));
                        }
                        atomic_write_json(&path, &meta)?;
                        Ok(meta)
                    }
                    other => Err(format!("Unsupported flint_spark_manage op: '{other}'")),
                }
            }
        });
    }

    // 6. flint_spark_storage
    {
        use flint_spark_runtime::storage::{read_storage_file_sync, update_storage_file_sync};
        use flint_spark_runtime::storage_layout::STORAGE_JSON;

        let store = Arc::clone(&store);
        router.register("flint_spark_storage", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let op = require_str(req, &["op"], "op")?;
                let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                let key = require_str(req, &["key"], "key")?;
                let guard = store.lock_spark(&spark_id).await;
                let storage_path = match op.as_str() {
                    "get" | "set" => store.spark_dir(&spark_id)?.join(STORAGE_JSON),
                    "draftGet" | "draftSet" => {
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        store
                            .spark_dir(&spark_id)?
                            .join("drafts")
                            .join(sanitize_path_component(&draft_id))
                            .join(STORAGE_JSON)
                    }
                    other => return Err(format!("Unsupported flint_spark_storage op: '{other}'")),
                };

                // RPC null means delete; workers may store a literal JSON null.
                let read = matches!(op.as_str(), "get" | "draftGet");
                let value = req.get("value").filter(|v| !v.is_null()).cloned();
                tokio::task::spawn_blocking(move || {
                    let _lock = guard;
                    if read {
                        let map =
                            read_storage_file_sync(&storage_path).map_err(|e| e.to_string())?;
                        Ok(map.get(&key).cloned().unwrap_or(Value::Null))
                    } else {
                        update_storage_file_sync(&storage_path, &key, value)
                            .map_err(|e| e.to_string())?;
                        Ok(Value::Null)
                    }
                })
                .await
                .map_err(|err| format!("Spark storage task failed: {err}"))?
            }
        });
    }

    // 7. flint_spark_draft
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_draft", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let op = require_str(req, &["op"], "op")?;
                let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                let _lock = store.lock_spark(&spark_id).await;
                let spark_dir = store.spark_dir(&spark_id)?;

                match op.as_str() {
                    "create" => {
                        let app = store.load_spark_record(&spark_id)?;
                        app.require_authoring_install()?;
                        let draft_id =
                            format!("draft-{}", &Uuid::new_v4().simple().to_string()[..10]);
                        let draft_dir = spark_dir.join("drafts").join(&draft_id);
                        fs::create_dir_all(draft_dir.join("source"))
                            .map_err(|err| format!("Failed to create draft dir: {err}"))?;
                        fs::write(
                            draft_dir.join("source").join("index.html"),
                            &app.source.html,
                        )
                        .ok();
                        fs::write(draft_dir.join("source").join("styles.css"), &app.source.css)
                            .ok();
                        fs::write(draft_dir.join("source").join("ui.js"), &app.source.ui_js).ok();
                        fs::write(
                            draft_dir.join("source").join("worker.js"),
                            &app.source.worker_js,
                        )
                        .ok();
                        let now = now_ms();
                        let draft = SparkDraftRecord {
                            app_id: spark_id,
                            draft_id: draft_id.clone(),
                            source_version: app.version,
                            status: "active".to_string(),
                            created_at: now,
                            updated_at: now,
                            draft_root: draft_dir.to_string_lossy().into_owned(),
                            app,
                        };
                        save_json_struct(&draft_dir.join("draft.json"), &draft)?;
                        to_json_value(draft)
                    }
                    "get" => {
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        let path = spark_dir
                            .join("drafts")
                            .join(sanitize_path_component(&draft_id))
                            .join("draft.json");
                        let raw = fs::read_to_string(&path)
                            .map_err(|err| format!("Draft '{draft_id}' not found: {err}"))?;
                        let draft: SparkDraftRecord = serde_json::from_str(&raw)
                            .map_err(|err| format!("Corrupt draft '{draft_id}': {err}"))?;
                        to_json_value(draft)
                    }
                    "syncFromFs" => {
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        let draft_dir = spark_dir
                            .join("drafts")
                            .join(sanitize_path_component(&draft_id));
                        let path = draft_dir.join("draft.json");
                        let raw = fs::read_to_string(&path)
                            .map_err(|err| format!("Draft '{draft_id}' not found: {err}"))?;
                        let mut draft: SparkDraftRecord = serde_json::from_str(&raw)
                            .map_err(|err| format!("Corrupt draft '{draft_id}': {err}"))?;
                        let src_dir = draft_dir.join("source");
                        if let Ok(html) = fs::read_to_string(src_dir.join("index.html")) {
                            draft.app.source.html = html;
                        }
                        if let Ok(css) = fs::read_to_string(src_dir.join("styles.css")) {
                            draft.app.source.css = css;
                        }
                        if let Ok(ui_js) = fs::read_to_string(src_dir.join("ui.js")) {
                            draft.app.source.ui_js = ui_js;
                        }
                        if let Ok(worker_js) = fs::read_to_string(src_dir.join("worker.js")) {
                            draft.app.source.worker_js = worker_js;
                        }
                        draft.app.compiled_html = draft.app.compile_for_install(&draft_dir)?;
                        draft.updated_at = now_ms();
                        save_json_struct(&path, &draft)?;
                        to_json_value(draft)
                    }
                    "setPermissions" => {
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        let permissions = req
                            .get("permissions")
                            .cloned()
                            .ok_or_else(|| "Missing 'permissions' parameter".to_string())?;
                        let path = spark_dir
                            .join("drafts")
                            .join(sanitize_path_component(&draft_id))
                            .join("draft.json");
                        let raw = fs::read_to_string(&path)
                            .map_err(|err| format!("Draft '{draft_id}' not found: {err}"))?;
                        let mut draft: SparkDraftRecord = serde_json::from_str(&raw)
                            .map_err(|err| format!("Corrupt draft '{draft_id}': {err}"))?;
                        draft.app.permissions = permissions;
                        draft.updated_at = now_ms();
                        save_json_struct(&path, &draft)?;
                        to_json_value(draft)
                    }
                    "permissionDiff" => {
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        let live = store.load_spark_record(&spark_id)?;
                        let path = spark_dir
                            .join("drafts")
                            .join(sanitize_path_component(&draft_id))
                            .join("draft.json");
                        let raw = fs::read_to_string(&path)
                            .map_err(|err| format!("Draft '{draft_id}' not found: {err}"))?;
                        let draft: SparkDraftRecord = serde_json::from_str(&raw)
                            .map_err(|err| format!("Corrupt draft '{draft_id}': {err}"))?;

                        let old_map = flatten_permission_keys(&live.permissions);
                        let new_map = flatten_permission_keys(&draft.app.permissions);
                        let mut added = Vec::new();
                        let mut expanded = Vec::new();
                        let mut removed = Vec::new();
                        for (k, v) in &new_map {
                            match old_map.get(k) {
                                None => added.push(k.clone()),
                                Some(old_v) if old_v != v => expanded.push(k.clone()),
                                _ => {}
                            }
                        }
                        for k in old_map.keys() {
                            if !new_map.contains_key(k) {
                                removed.push(k.clone());
                            }
                        }
                        let high_risk = added
                            .iter()
                            .chain(expanded.iter())
                            .any(|k| matches!(k.as_str(), "shell" | "fs" | "net" | "node"));
                        Ok(json!({
                            "high_risk": high_risk,
                            "added": added,
                            "expanded": expanded,
                            "removed": removed,
                        }))
                    }
                    "apply" => {
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        let draft_dir = spark_dir
                            .join("drafts")
                            .join(sanitize_path_component(&draft_id));
                        let path = draft_dir.join("draft.json");
                        let raw = fs::read_to_string(&path)
                            .map_err(|err| format!("Draft '{draft_id}' not found: {err}"))?;
                        let draft: SparkDraftRecord = serde_json::from_str(&raw)
                            .map_err(|err| format!("Corrupt draft '{draft_id}': {err}"))?;
                        let current = store.load_spark_record(&spark_id)?;
                        current.require_authoring_install()?;
                        if draft.app.id != spark_id {
                            return Err("Spark draft has inconsistent record identity".into());
                        }
                        let mut updated = draft.app;
                        updated.version = current.version.saturating_add(1);
                        updated.updated_at = now_ms();
                        updated.compiled_html =
                            updated.compile_for_install(&store.spark_dir(&spark_id)?)?;
                        store.save_spark_record(&updated)?;
                        let _ = fs::remove_dir_all(&draft_dir);
                        drop(_lock);
                        store
                            .spark_runtime
                            .draft_worker_stop(&spark_id, &draft_id)
                            .await;
                        let _ = store
                            .spark_runtime
                            .worker_stop(&spark_id, "pending-restart", &events)
                            .await;
                        let payload = json!({
                            "id": spark_id,
                            "sparkId": spark_id,
                            "action": "draftApplied"
                        });
                        events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                        events.emit(SPARK_RECOMPILED_EVENT, payload.clone());
                        events.emit(SPARK_UPDATED_EVENT, payload);
                        to_json_value(updated)
                    }
                    "discard" => {
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        let draft_dir = spark_dir
                            .join("drafts")
                            .join(sanitize_path_component(&draft_id));
                        if draft_dir.exists() {
                            let _ = fs::remove_dir_all(&draft_dir);
                        }
                        drop(_lock);
                        store
                            .spark_runtime
                            .draft_worker_stop(&spark_id, &draft_id)
                            .await;
                        Ok(Value::Null)
                    }
                    other => Err(format!("Unsupported flint_spark_draft op: '{other}'")),
                }
            }
        });
    }

    // 8. flint_spark_ai
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_ai", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let op = require_str(req, &["op"], "op")?;
                let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;

                match op.as_str() {
                    "listModels" => {
                        let perms = {
                            let _lock = store.lock_spark(&spark_id).await;
                            store.load_spark_record(&spark_id).ok().map(|r| {
                                RemoteSparkVoiceStore::parse_spark_permissions(&r.permissions)
                            })
                        };
                        let models = store.spark_runtime.ai_list_models(perms.as_ref()).await?;
                        to_json_value(models)
                    }
                    "cancel" => {
                        let stream_id = require_str(req, &["streamId", "stream_id"], "streamId")?;
                        store
                            .spark_ai_cancelled
                            .lock()
                            .await
                            .insert(stream_id.clone());
                        let _ = store
                            .spark_runtime
                            .ai_cancel(&spark_id, &stream_id, &events);
                        Ok(Value::Null)
                    }
                    "complete" => {
                        let prompt = require_str(req, &["prompt"], "prompt")?;
                        let system_prompt = extract_str(req, &["systemPrompt", "system_prompt"])
                            .map(str::to_string);
                        let model = extract_str(req, &["model"]).map(str::to_string);
                        let max_tokens = req
                            .get("maxTokens")
                            .or_else(|| req.get("max_tokens"))
                            .and_then(Value::as_u64)
                            .and_then(|v| u32::try_from(v).ok());
                        let temperature = req.get("temperature").and_then(Value::as_f64);
                        let stream_id =
                            extract_str(req, &["streamId", "stream_id", "requestId", "request_id"])
                                .map(str::to_string);

                        let perms = {
                            let _lock = store.lock_spark(&spark_id).await;
                            let record = store.load_spark_record(&spark_id)?;
                            RemoteSparkVoiceStore::parse_spark_permissions(&record.permissions)
                        };
                        let output = store
                            .spark_runtime
                            .ai_complete(
                                &perms,
                                SparkAiCompleteParams {
                                    spark_id,
                                    prompt,
                                    system_prompt,
                                    model,
                                    max_tokens,
                                    temperature,
                                    stream_id,
                                },
                                &events,
                            )
                            .await?;
                        to_json_value(output)
                    }
                    "chat" => {
                        let stream_id = require_str(
                            req,
                            &["streamId", "stream_id", "requestId", "request_id"],
                            "streamId",
                        )?;
                        let messages_val = req
                            .get("messages")
                            .cloned()
                            .ok_or_else(|| "Missing 'messages' parameter".to_string())?;
                        let messages: Vec<SparkAiChatMessageInput> =
                            serde_json::from_value(messages_val)
                                .map_err(|err| format!("Invalid 'messages' array: {err}"))?;
                        let system_prompt = extract_str(req, &["systemPrompt", "system_prompt"])
                            .map(str::to_string);
                        let model = extract_str(req, &["model"]).map(str::to_string);
                        let max_tokens = req
                            .get("maxTokens")
                            .or_else(|| req.get("max_tokens"))
                            .and_then(Value::as_u64)
                            .and_then(|v| u32::try_from(v).ok());
                        let temperature = req.get("temperature").and_then(Value::as_f64);

                        let perms = {
                            let _lock = store.lock_spark(&spark_id).await;
                            let record = store.load_spark_record(&spark_id)?;
                            RemoteSparkVoiceStore::parse_spark_permissions(&record.permissions)
                        };
                        let started_id = store
                            .spark_runtime
                            .ai_chat_start(
                                &perms,
                                SparkAiChatParams {
                                    spark_id,
                                    messages,
                                    stream_id,
                                    system_prompt,
                                    model,
                                    max_tokens,
                                    temperature,
                                },
                                events,
                            )
                            .await?;
                        Ok(json!({ "streamId": started_id }))
                    }
                    other => Err(format!("Unsupported flint_spark_ai op: '{other}'")),
                }
            }
        });
    }

    // 8b. flint_spark_worker (supersedes standalone stub in flint_native.rs)
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_worker", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let op = require_str(req, &["op"], "op")?;
                match op.as_str() {
                    "listRunning" => {
                        let running = store.spark_runtime.worker_list_running().await;
                        to_json_value(running)
                    }
                    "status" => {
                        let status = store.spark_runtime.worker_pool_status().await;
                        to_json_value(status)
                    }
                    "stop" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let _ = store
                            .spark_runtime
                            .worker_stop(&spark_id, "manual-stop", &events)
                            .await;
                        Ok(Value::Null)
                    }
                    "restart" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let workspace_path = extract_str(req, &["workspacePath", "workspace_path"])
                            .map(str::to_string);
                        let ctx = {
                            let _lock = store.lock_spark(&spark_id).await;
                            let record = store.load_spark_record(&spark_id)?;
                            store.build_spark_worker_context(&record, workspace_path)?
                        };
                        if ctx.market_strict {
                            return Err("Isolated Sparks cannot start a Node/Bun worker.".into());
                        }
                        store.spark_runtime.worker_restart(ctx, &events).await
                    }
                    "call" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let method = require_str(req, &["method"], "method")?;
                        let call_params = req.get("params").cloned().unwrap_or_else(|| json!({}));
                        let workspace_path = extract_str(req, &["workspacePath", "workspace_path"])
                            .map(str::to_string);
                        let ctx = {
                            let _lock = store.lock_spark(&spark_id).await;
                            let record = store.load_spark_record(&spark_id)?;
                            store.build_spark_worker_context(&record, workspace_path)?
                        };
                        let (result, cleared_runtime) = store
                            .spark_runtime
                            .worker_call(ctx, &method, call_params, &events)
                            .await?;
                        if cleared_runtime {
                            let _lock = store.lock_spark(&spark_id).await;
                            if let Ok(mut record) = store.load_spark_record(&spark_id) {
                                if let Some(rt) = record.runtime.as_mut() {
                                    rt.worker_restart_required = false;
                                    rt.deps_dirty = false;
                                }
                                let _ = store.save_spark_record(&record);
                            }
                        }
                        Ok(result)
                    }
                    "hostCall" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let method = require_str(req, &["method"], "method")?;
                        let call_params = req.get("params").cloned().unwrap_or_else(|| json!({}));
                        let workspace_path = extract_str(req, &["workspacePath", "workspace_path"])
                            .map(str::to_string);
                        let (spark_dir, perms, market_strict) = {
                            let _lock = store.lock_spark(&spark_id).await;
                            let record = store.load_spark_record(&spark_id)?;
                            (
                                store.spark_dir(&spark_id)?,
                                RemoteSparkVoiceStore::parse_spark_permissions(&record.permissions),
                                record.market_strict(),
                            )
                        };
                        store
                            .spark_runtime
                            .worker_host_call(
                                &spark_id,
                                &spark_dir,
                                &perms,
                                market_strict,
                                workspace_path.as_deref(),
                                &[],
                                &method,
                                call_params,
                            )
                            .await
                    }
                    "draftCall" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        let method = require_str(req, &["method"], "method")?;
                        let call_params = req.get("params").cloned().unwrap_or_else(|| json!({}));
                        let workspace_path = extract_str(req, &["workspacePath", "workspace_path"])
                            .map(str::to_string);
                        let (draft_dir, perms, src_rev, deps_rev) = {
                            let _lock = store.lock_spark(&spark_id).await;
                            let draft_dir = store
                                .spark_dir(&spark_id)?
                                .join("drafts")
                                .join(sanitize_path_component(&draft_id));
                            let raw = fs::read_to_string(draft_dir.join("draft.json"))
                                .map_err(|err| format!("Draft '{draft_id}' not found: {err}"))?;
                            let draft: SparkDraftRecord = serde_json::from_str(&raw)
                                .map_err(|err| format!("Corrupt draft '{draft_id}': {err}"))?;
                            let perms = RemoteSparkVoiceStore::parse_spark_permissions(
                                &draft.app.permissions,
                            );
                            if draft.app.market_strict() {
                                return Err("Isolated Sparks cannot start a draft worker.".into());
                            }
                            let src_rev = draft
                                .app
                                .runtime
                                .as_ref()
                                .map(|r| r.source_revision.clone())
                                .unwrap_or_else(|| format!("rev-{}", draft.app.version));
                            let deps_rev = draft
                                .app
                                .runtime
                                .as_ref()
                                .map(|r| r.deps_revision.clone())
                                .unwrap_or_else(|| format!("deps-{}", draft.app.version));
                            (draft_dir, perms, src_rev, deps_rev)
                        };
                        store
                            .spark_runtime
                            .draft_worker_call(
                                &spark_id,
                                &draft_id,
                                &draft_dir,
                                &perms,
                                &src_rev,
                                &deps_rev,
                                workspace_path.as_deref(),
                                &[],
                                &method,
                                call_params,
                                &events,
                            )
                            .await
                    }
                    "draftHostCall" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        let method = require_str(req, &["method"], "method")?;
                        let call_params = req.get("params").cloned().unwrap_or_else(|| json!({}));
                        let workspace_path = extract_str(req, &["workspacePath", "workspace_path"])
                            .map(str::to_string);
                        let (draft_dir, perms, strict) = {
                            let _lock = store.lock_spark(&spark_id).await;
                            let draft_dir = store
                                .spark_dir(&spark_id)?
                                .join("drafts")
                                .join(sanitize_path_component(&draft_id));
                            let raw = fs::read_to_string(draft_dir.join("draft.json"))
                                .map_err(|err| format!("Draft '{draft_id}' not found: {err}"))?;
                            let draft: SparkDraftRecord = serde_json::from_str(&raw)
                                .map_err(|err| format!("Corrupt draft '{draft_id}': {err}"))?;
                            (
                                draft_dir,
                                RemoteSparkVoiceStore::parse_spark_permissions(
                                    &draft.app.permissions,
                                ),
                                draft.app.market_strict(),
                            )
                        };
                        store
                            .spark_runtime
                            .worker_host_call(
                                &spark_id,
                                &draft_dir,
                                &perms,
                                strict,
                                workspace_path.as_deref(),
                                &[],
                                &method,
                                call_params,
                            )
                            .await
                    }
                    "draftStop" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        store
                            .spark_runtime
                            .draft_worker_stop(&spark_id, &draft_id)
                            .await;
                        Ok(Value::Null)
                    }
                    other => Err(format!("Unsupported flint_spark_worker op: '{other}'")),
                }
            }
        });
    }

    // 8c. flint_spark_worker_call (direct shorthand for Spark JS Worker RPC)
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_worker_call", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id", "appId"], "sparkId")?;
                let method = require_str(req, &["method"], "method")?;
                let call_params = req.get("params").cloned().unwrap_or_else(|| json!({}));
                let workspace_path =
                    extract_str(req, &["workspacePath", "workspace_path"]).map(str::to_string);
                let ctx = {
                    let _lock = store.lock_spark(&spark_id).await;
                    let record = store.load_spark_record(&spark_id)?;
                    store.build_spark_worker_context(&record, workspace_path)?
                };
                let (result, cleared_runtime) = store
                    .spark_runtime
                    .worker_call(ctx, &method, call_params, &events)
                    .await?;
                if cleared_runtime {
                    let _lock = store.lock_spark(&spark_id).await;
                    if let Ok(mut record) = store.load_spark_record(&spark_id) {
                        if let Some(rt) = record.runtime.as_mut() {
                            rt.worker_restart_required = false;
                            rt.deps_dirty = false;
                        }
                        let _ = store.save_spark_record(&record);
                    }
                }
                Ok(result)
            }
        });
    }

    // 9–10. Both hosts use the same parameterized SQLite engine and wire types.
    for (command, query) in [
        ("flint_spark_db_execute", false),
        ("flint_spark_db_query", true),
    ] {
        let store = Arc::clone(&store);
        router.register(command, move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                let sql = require_str(req, &["sql"], "sql")?;
                let values: Vec<SparkSqlValue> = req
                    .get("params")
                    .cloned()
                    .map(serde_json::from_value)
                    .transpose()
                    .map_err(|err| format!("Invalid SQL params: {err}"))?
                    .unwrap_or_default();
                let guard = store.lock_spark(&spark_id).await;
                tokio::task::spawn_blocking(move || {
                    // The job can outlive its RPC future after cancellation.
                    let _lock = guard;
                    if !store
                        .spark_declared_permissions(&spark_id)?
                        .contains(&SparkPermission::Db)
                    {
                        return Err(format!(
                            "spark {spark_id} does not declare required permission `db`"
                        ));
                    }
                    if query {
                        let result = store
                            .spark_db
                            .query(&spark_id, &sql, &values)
                            .map_err(|e| e.to_string())?;
                        to_json_value(result)
                    } else {
                        let changed = store
                            .spark_db
                            .execute(&spark_id, &sql, &values)
                            .map_err(|e| e.to_string())?;
                        Ok(json!(changed))
                    }
                })
                .await
                .map_err(|err| format!("Spark database task failed: {err}"))?
            }
        });
    }

    // 11. flint_spark_snapshot_list
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_snapshot_list", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                let _lock = store.lock_spark(&spark_id).await;
                let spark_dir = snapshot_spark_root(&store.sparks_root_dir(), &spark_id)?;
                let mut summaries = Vec::new();
                visit_snapshot_versions(&spark_dir, &spark_id, |ver| {
                    summaries.push(SparkSnapshotSummary {
                        version_id: ver.version_id,
                        spark_id: ver.spark_id,
                        revision: ver.revision,
                        reason: ver.reason,
                        content_hash: ver.content_hash,
                        created_at_ms: ver.created_at_ms,
                        file_count: ver.files.len(),
                        total_bytes: ver.total_bytes,
                    });
                })?;
                summaries.sort_by(|a, b| b.revision.cmp(&a.revision));
                to_json_value(summaries)
            }
        });
    }

    // 12. flint_spark_snapshot_capture
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_snapshot_capture", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                let reason = extract_str(req, &["reason"]).unwrap_or("manual");
                let _lock = store.lock_spark(&spark_id).await;
                let spark_dir = snapshot_spark_root(&store.sparks_root_dir(), &spark_id)?;
                let version = capture_spark_snapshot_impl(&spark_dir, &spark_id, reason)?;
                to_json_value(version)
            }
        });
    }

    // 13. flint_spark_snapshot_rollback
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_snapshot_rollback", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                let version_id = require_str(req, &["versionId", "version_id"], "versionId")?;
                let _lock = store.lock_spark(&spark_id).await;
                let result =
                    rollback_spark_snapshot_impl(&store.sparks_root_dir(), &spark_id, &version_id)?;
                let payload = json!({
                    "id": spark_id,
                    "sparkId": spark_id,
                    "action": "snapshotRolledBack",
                    "versionId": version_id
                });
                events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                events.emit(SPARK_UPDATED_EVENT, payload);
                to_json_value(result)
            }
        });
    }

    // 14. flint_spark_bundle_export
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_bundle_export", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                let archive_path =
                    require_str(req, &["archivePath", "archive_path"], "archivePath")?;
                let name = require_str(req, &["name"], "name")?;
                let version = require_str(req, &["version"], "version")?;
                let entry = require_str(req, &["entry"], "entry")?;
                let description = extract_str(req, &["description"]).map(str::to_string);
                let icon = extract_str(req, &["icon"]).map(str::to_string);
                let source_revision =
                    extract_str(req, &["sourceRevision", "source_revision"]).map(str::to_string);
                let permissions: Vec<SparkPermission> = req
                    .get("permissions")
                    .cloned()
                    .map(serde_json::from_value)
                    .transpose()
                    .map_err(|err| format!("Invalid permissions: {err}"))?
                    .unwrap_or_default();
                let metadata: BTreeMap<String, Value> = req
                    .get("metadata")
                    .cloned()
                    .map(serde_json::from_value)
                    .transpose()
                    .map_err(|err| format!("Invalid metadata: {err}"))?
                    .unwrap_or_default();

                let _lock = store.lock_spark(&spark_id).await;
                let manifest = SparkManifest {
                    format_version: 1,
                    kind: "spark".to_string(),
                    id: spark_id.clone(),
                    name,
                    version,
                    description,
                    icon,
                    entry,
                    permissions,
                    metadata,
                    source_revision,
                };

                to_json_value(export_spark_bundle_impl(
                    &store.sparks_root_dir(),
                    manifest,
                    archive_path,
                )?)
            }
        });
    }

    // 15. flint_spark_bundle_inspect
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_bundle_inspect", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let archive_path =
                    require_str(req, &["archivePath", "archive_path"], "archivePath")?;
                let reviewed =
                    tokio::task::spawn_blocking(move || inspect_daemon_bundle(archive_path))
                        .await
                        .map_err(|e| format!("Spark bundle inspection failed: {e}"))??;
                let review = reviewed.review.clone();
                let review_id = Uuid::new_v4().to_string();
                // A review holds immutable bytes, not a path that can change.
                // Bound abandoned review handles as well as individual archives.
                let mut reviews = store.spark_reviews.lock().await;
                reviews
                    .retain(|_, bundle| bundle.issued_at.elapsed() < Duration::from_secs(30 * 60));
                if reviews.len() >= 16
                    || reviews.values().map(|b| b.review.total_bytes).sum::<u64>()
                        + review.total_bytes
                        > 64 * 1024 * 1024
                {
                    return Err("Too many pending Spark import reviews".into());
                }
                reviews.insert(review_id.clone(), reviewed);
                Ok(json!({
                    "reviewId": review_id,
                    "review": review,
                }))
            }
        });
    }

    // 16. flint_spark_bundle_import
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_bundle_import", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let review_id = require_str(req, &["reviewId", "review_id"], "reviewId")?;
                // An explicit [] consents to a package with no permissions. An
                // omitted approval is not consent, even for such a package.
                let approved: Vec<SparkPermission> = serde_json::from_value(
                    req.get("approved")
                        .ok_or("Missing approved Spark permissions")?
                        .clone(),
                )
                .map_err(|e| format!("Invalid approved permissions: {e}"))?;

                let reviewed = store
                    .spark_reviews
                    .lock()
                    .await
                    .remove(&review_id)
                    .filter(|bundle| bundle.issued_at.elapsed() < Duration::from_secs(30 * 60))
                    .ok_or_else(|| {
                        format!("spark import review not found or expired: {review_id}")
                    })?;

                let spark_id = reviewed.review.manifest.id.clone();
                let gate = store.lock_spark(&spark_id).await;
                let root = store.sparks_root_dir();
                let result = tokio::task::spawn_blocking(move || {
                    // Keep the installation gate even if the RPC future is cancelled.
                    let _gate = gate;
                    install_reviewed_bundle(&root, reviewed, approved)
                })
                .await
                .map_err(|e| format!("Spark bundle import failed: {e}"))??;

                let payload = json!({
                    "id": spark_id,
                    "sparkId": spark_id,
                    "action": "bundleImported"
                });
                events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                events.emit(SPARK_CREATED_EVENT, payload);
                to_json_value(result)
            }
        });
    }

    // 17. flint_spark_bus_authorize
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_bus_authorize", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                let cap_val = req
                    .get("capability")
                    .cloned()
                    .ok_or_else(|| "Missing 'capability' parameter".to_string())?;
                let capability: FlintBusCapability = serde_json::from_value(cap_val)
                    .map_err(|err| format!("Invalid Flint Bus capability: {err}"))?;
                let required = capability.required_permission();
                let perms = store.spark_declared_permissions(&spark_id)?;
                if !perms.contains(&required) {
                    return Err(format!(
                        "spark {spark_id} does not declare required permission for capability {:?}",
                        capability
                    ));
                }
                Ok(json!({
                    "capability": capability,
                    "permission": required,
                }))
            }
        });
    }

    // 17a. flint_spark_bus_call — fail-closed Flint Bus runtime dispatcher
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_bus_call", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id", "appId"], "sparkId")?;
                let method = require_str(req, &["method"], "method")?;
                let call_params = req.get("params").cloned().unwrap_or_else(|| json!({}));
                let perms: Vec<flint_spark_runtime::SparkPermission> = store
                    .spark_declared_permissions(&spark_id)?
                    .into_iter()
                    .map(|p| match p {
                        SparkPermission::Fs => flint_spark_runtime::SparkPermission::Fs,
                        SparkPermission::Shell => flint_spark_runtime::SparkPermission::Shell,
                        SparkPermission::Net => flint_spark_runtime::SparkPermission::Net,
                        SparkPermission::FlintItems => {
                            flint_spark_runtime::SparkPermission::FlintItems
                        }
                        SparkPermission::FlintWorkspace => {
                            flint_spark_runtime::SparkPermission::FlintWorkspace
                        }
                        SparkPermission::Db => flint_spark_runtime::SparkPermission::Db,
                        SparkPermission::Schedule => flint_spark_runtime::SparkPermission::Schedule,
                    })
                    .collect();
                store
                    .spark_bus
                    .dispatch_call(&spark_id, &perms, &method, call_params, &events)
                    .await
            }
        });
    }

    // 17a-2. flint_spark_schedule_list
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_schedule_list", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id", "appId"], "sparkId")?;
                let jobs = store.spark_bus.list_schedules(&spark_id)?;
                to_json_value(json!({ "jobs": jobs }))
            }
        });
    }

    // 17a-3. flint_spark_schedule_cancel
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_schedule_cancel", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id", "appId"], "sparkId")?;
                let cancel_all = req.get("all").and_then(Value::as_bool).unwrap_or(false);
                if cancel_all {
                    let removed = store.spark_bus.cancel_all_for_spark(&spark_id).await?;
                    return Ok(json!({ "cancelled": removed }));
                }
                let job_id = require_str(req, &["jobId", "job_id", "id"], "jobId")?;
                let removed = store.spark_bus.cancel_schedule(&spark_id, &job_id)?;
                Ok(json!({ "cancelled": removed, "jobId": job_id }))
            }
        });
    }

    spark_agent::register(router, &store);

    // 17b. flint_spark_agent_tools_list
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_agent_tools_list", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let app_id = extract_str(req, &["sparkId", "spark_id", "appId"]);
                store.spark_runtime.surface_list_agent_tools(app_id).await
            }
        });
    }

    // 17c. flint_spark_agent_tool_invoke
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_agent_tool_invoke", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let app_id = require_str(req, &["sparkId", "spark_id", "appId"], "sparkId")?;
                let tool_name = require_str(req, &["toolName", "tool_name"], "toolName")?;
                let call_params = req.get("params").cloned().unwrap_or_else(|| json!({}));
                let auto_wake = req
                    .get("autoWake")
                    .or_else(|| req.get("auto_wake"))
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let timeout_ms = req
                    .get("timeoutMs")
                    .or_else(|| req.get("timeout_ms"))
                    .and_then(Value::as_u64);
                store
                    .spark_runtime
                    .surface_invoke_agent_tool(
                        &app_id,
                        &tool_name,
                        call_params,
                        auto_wake,
                        timeout_ms,
                    )
                    .await
            }
        });
    }

    // 23. flint_spark_pip_open
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_pip_open", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let app_id =
                    require_str(req, &["appId", "app_id", "sparkId", "spark_id"], "appId")?;
                if !validate_spark_id(&app_id) {
                    return Err("Invalid Spark appId for PiP window".to_string());
                }
                let title = extract_str(req, &["title"])
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(&app_id)
                    .to_string();
                let url = match extract_str(req, &["url"]) {
                    Some(raw_url) => validate_pip_url(raw_url)?,
                    None => format!("spark://{app_id}.localhost/?surface=pip"),
                };
                let corner = extract_str(req, &["corner"]).unwrap_or("br").to_string();
                let width = req.get("width").and_then(Value::as_u64).map(|v| v as u32);
                let height = req.get("height").and_then(Value::as_u64).map(|v| v as u32);

                let state = SparkPipState {
                    app_id,
                    title,
                    url,
                    corner,
                    width,
                    height,
                    visible: true,
                };
                *store.spark_pip.lock().await = Some(state.clone());
                events.emit(
                    SPARK_PIP_CHANGED_EVENT,
                    serde_json::to_value(&state).unwrap_or(Value::Null),
                );
                Ok(Value::Null)
            }
        });
    }

    // 24. flint_spark_pip_snap
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_pip_snap", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let corner = require_str(req, &["corner"], "corner")?;
                let mut guard = store.spark_pip.lock().await;
                if let Some(state) = guard.as_mut() {
                    state.corner = corner;
                    let payload = serde_json::to_value(state).unwrap_or(Value::Null);
                    events.emit(SPARK_PIP_CHANGED_EVENT, payload);
                }
                Ok(Value::Null)
            }
        });
    }

    // 25. flint_spark_pip_close
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_pip_close", move |_params, events| {
            let store = Arc::clone(&store);
            async move {
                *store.spark_pip.lock().await = None;
                events.emit(SPARK_PIP_CHANGED_EVENT, Value::Null);
                Ok(Value::Null)
            }
        });
    }

    // 26. flint_spark_render_slide_page
    {
        router.register("flint_spark_render_slide_page", move |params, _events| async move {
            let req = unwrap_request(&params);
            let html = require_str(req, &["html"], "html")?;
            let format = extract_str(req, &["format"])
                .unwrap_or("svg")
                .to_ascii_lowercase();
            let width = req.get("width").and_then(Value::as_u64).unwrap_or(1280);
            let height = req.get("height").and_then(Value::as_u64).unwrap_or(720);

            match format.as_str() {
                "svg" => {
                    validate_slide_svg_html(&html)?;
                    let svg = format!(
                        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{width}\" height=\"{height}\"><foreignObject width=\"100%\" height=\"100%\"><div xmlns=\"http://www.w3.org/1999/xhtml\">{html}</div></foreignObject></svg>"
                    );
                    Ok(Value::String(format!(
                        "data:image/svg+xml;base64,{}",
                        base64_encode(svg.as_bytes())
                    )))
                }
                "html" => {
                    if html.len() > MAX_SLIDE_HTML_BYTES {
                        return Err(format!(
                            "Slide HTML exceeds maximum allowed size of {} bytes",
                            MAX_SLIDE_HTML_BYTES
                        ));
                    }
                    Ok(Value::String(format!(
                        "data:text/html;base64,{}",
                        base64_encode(html.as_bytes())
                    )))
                }
                other => Err(format!(
                    "Slide raster export format '{other}' requires an Electron/Chromium renderer"
                )),
            }
        });
    }
}

// ============================================================================
// Section 6: Desktop Cards (7 commands)
// ============================================================================

fn annotate_card_pinning(mut card: DesktopCardRecord) -> DesktopCardRecord {
    card.desktop_pinning_supported = Some(cfg!(target_os = "windows"));
    card
}

fn register_desktop_card_commands(router: &mut DaemonRouter, store: Arc<RemoteSparkVoiceStore>) {
    // 1. desktop_card_list
    {
        let store = Arc::clone(&store);
        router.register("desktop_card_list", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let guard = store.desktop_cards.lock().await;
                let cards = guard
                    .cards
                    .iter()
                    .cloned()
                    .map(annotate_card_pinning)
                    .collect();
                to_json_value(DesktopCardList {
                    enabled: guard.enabled,
                    cards,
                    desktop_pinning_supported: cfg!(target_os = "windows"),
                })
            }
        });
    }

    // 2. desktop_card_get
    {
        let store = Arc::clone(&store);
        router.register("desktop_card_get", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let card_id = require_str(req, &["cardId", "card_id", "id"], "cardId")?;
                let guard = store.desktop_cards.lock().await;
                let card = guard
                    .cards
                    .iter()
                    .find(|c| c.id == card_id)
                    .cloned()
                    .map(annotate_card_pinning)
                    .ok_or_else(|| format!("Desktop card '{card_id}' not found"))?;
                to_json_value(card)
            }
        });
    }

    // 3. desktop_card_set_visible
    {
        let store = Arc::clone(&store);
        router.register("desktop_card_set_visible", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let card_id = require_str(req, &["cardId", "card_id", "id"], "cardId")?;
                let visible = req
                    .get("visible")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| "Missing 'visible' boolean parameter".to_string())?;
                let mut guard = store.desktop_cards.lock().await;
                let card = guard
                    .cards
                    .iter_mut()
                    .find(|c| c.id == card_id)
                    .ok_or_else(|| format!("Desktop card '{card_id}' not found"))?;
                card.visible = visible;
                card.updated_at_ms = now_ms();
                let updated = annotate_card_pinning(card.clone());
                save_json_struct(&store.desktop_cards_path(), &*guard)?;
                drop(guard);

                events.emit(
                    DESKTOP_CARD_CHANGED_EVENT,
                    json!({ "cardId": card_id, "card": updated, "deleted": false }),
                );
                to_json_value(updated)
            }
        });
    }

    // 4. desktop_card_delete
    {
        let store = Arc::clone(&store);
        router.register("desktop_card_delete", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let card_id = require_str(req, &["cardId", "card_id", "id"], "cardId")?;
                let mut guard = store.desktop_cards.lock().await;
                let before = guard.cards.len();
                guard.cards.retain(|c| c.id != card_id);
                if guard.cards.len() == before {
                    return Err(format!("Desktop card '{card_id}' not found"));
                }
                save_json_struct(&store.desktop_cards_path(), &*guard)?;
                drop(guard);

                events.emit(
                    DESKTOP_CARD_CHANGED_EVENT,
                    json!({ "cardId": card_id, "card": Value::Null, "deleted": true }),
                );
                Ok(Value::Null)
            }
        });
    }

    // 5. desktop_card_refresh
    {
        let store = Arc::clone(&store);
        router.register("desktop_card_refresh", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let card_id = require_str(req, &["cardId", "card_id", "id"], "cardId")?;
                let data_source = {
                    let guard = store.desktop_cards.lock().await;
                    let card = guard
                        .cards
                        .iter()
                        .find(|c| c.id == card_id)
                        .ok_or_else(|| format!("Desktop card '{card_id}' not found"))?;
                    card.data_source.clone()
                };

                let mut snapshot = json!({ "fetchedAtMs": now_ms() });
                if let Some(ds) = data_source {
                    if ds.get("kind").and_then(Value::as_str) == Some("command") {
                        if let Some(cmd_str) = ds.get("command").and_then(Value::as_str) {
                            let parse_json =
                                ds.get("parse").and_then(Value::as_str) == Some("json");
                            match run_active_ssh_command(&ActiveSshTransport::Local, cmd_str).await
                            {
                                Ok((stdout, stderr, 0)) => {
                                    let val = if parse_json {
                                        serde_json::from_str::<Value>(stdout.trim()).unwrap_or_else(
                                            |_| Value::String(stdout.trim().to_string()),
                                        )
                                    } else {
                                        Value::String(stdout.trim().to_string())
                                    };
                                    snapshot["value"] = val;
                                    if !stderr.trim().is_empty() {
                                        snapshot["warning"] =
                                            Value::String(stderr.trim().to_string());
                                    }
                                }
                                Ok((_, stderr, code)) => {
                                    snapshot["error"] =
                                        Value::String(if stderr.trim().is_empty() {
                                            format!("Command exited with code {code}")
                                        } else {
                                            stderr.trim().to_string()
                                        });
                                }
                                Err(err) => {
                                    snapshot["error"] = Value::String(err);
                                }
                            }
                        }
                    }
                }

                let mut guard = store.desktop_cards.lock().await;
                let card = guard
                    .cards
                    .iter_mut()
                    .find(|c| c.id == card_id)
                    .ok_or_else(|| format!("Desktop card '{card_id}' not found"))?;
                card.last_data = Some(snapshot);
                card.updated_at_ms = now_ms();
                let updated = annotate_card_pinning(card.clone());
                save_json_struct(&store.desktop_cards_path(), &*guard)?;
                drop(guard);

                events.emit(
                    DESKTOP_CARD_CHANGED_EVENT,
                    json!({ "cardId": card_id, "card": updated, "deleted": false }),
                );
                to_json_value(updated)
            }
        });
    }

    // 6. desktop_card_set_checklist_item
    {
        let store = Arc::clone(&store);
        router.register("desktop_card_set_checklist_item", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let card_id = require_str(req, &["cardId", "card_id", "id"], "cardId")?;
                let item_id = require_str(req, &["itemId", "item_id"], "itemId")?;
                let done = req
                    .get("done")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| "Missing 'done' boolean parameter".to_string())?;
                let mut guard = store.desktop_cards.lock().await;
                let card = guard
                    .cards
                    .iter_mut()
                    .find(|c| c.id == card_id)
                    .ok_or_else(|| format!("Desktop card '{card_id}' not found"))?;
                if card.template.get("kind").and_then(Value::as_str) != Some("checklist") {
                    return Err(format!("Desktop card '{card_id}' is not a checklist card"));
                }
                let items = card
                    .template
                    .get_mut("items")
                    .and_then(Value::as_array_mut)
                    .ok_or_else(|| format!("Checklist card '{card_id}' has no items array"))?;
                let item = items
                    .iter_mut()
                    .find(|it| it.get("id").and_then(Value::as_str) == Some(item_id.as_str()))
                    .ok_or_else(|| format!("Checklist item '{item_id}' not found"))?;
                if let Some(obj) = item.as_object_mut() {
                    obj.insert("done".to_string(), Value::Bool(done));
                }
                card.updated_at_ms = now_ms();
                let updated = annotate_card_pinning(card.clone());
                save_json_struct(&store.desktop_cards_path(), &*guard)?;
                drop(guard);

                events.emit(
                    DESKTOP_CARD_CHANGED_EVENT,
                    json!({ "cardId": card_id, "card": updated, "deleted": false }),
                );
                to_json_value(updated)
            }
        });
    }

    // 7. desktop_card_set_always_on_top
    {
        let store = Arc::clone(&store);
        router.register("desktop_card_set_always_on_top", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let card_id = require_str(req, &["cardId", "card_id", "id"], "cardId")?;
                let always_on_top = req
                    .get("alwaysOnTop")
                    .or_else(|| req.get("always_on_top"))
                    .and_then(Value::as_bool)
                    .ok_or_else(|| "Missing 'alwaysOnTop' boolean parameter".to_string())?;
                let desktop_pinned = req
                    .get("desktopPinned")
                    .or_else(|| req.get("desktop_pinned"))
                    .and_then(Value::as_bool);

                let mut guard = store.desktop_cards.lock().await;
                let card = guard
                    .cards
                    .iter_mut()
                    .find(|c| c.id == card_id)
                    .ok_or_else(|| format!("Desktop card '{card_id}' not found"))?;
                card.always_on_top = always_on_top;
                if always_on_top {
                    card.desktop_pinned = Some(false);
                } else if let Some(pinned) = desktop_pinned {
                    card.desktop_pinned = Some(pinned);
                }
                card.desktop_pin_failure = None;
                card.updated_at_ms = now_ms();
                let updated = annotate_card_pinning(card.clone());
                save_json_struct(&store.desktop_cards_path(), &*guard)?;
                drop(guard);

                events.emit(
                    DESKTOP_CARD_CHANGED_EVENT,
                    json!({ "cardId": card_id, "card": updated, "deleted": false }),
                );
                to_json_value(updated)
            }
        });
    }
}

// ============================================================================
// Section 7: Computer Use / Slipwing / Fingerprint Browser / Peer Host (23 commands)
// ============================================================================

fn register_computer_use_fp_peer_commands(
    router: &mut DaemonRouter,
    store: Arc<RemoteSparkVoiceStore>,
) {
    // ---- Computer Use & Slipwing (4 commands) ----

    // 1. computer_use_get_status
    {
        let store = Arc::clone(&store);
        router.register("computer_use_get_status", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let enabled = store.slipwing_runtime.is_computer_use_enabled().await;
                let slipwing = store.slipwing_runtime.get_status().await;
                to_json_value(ComputerUseStatusResponse {
                    computer_use_enabled: enabled,
                    accessibility_granted: false,
                    screen_capture_granted: false,
                    platform_note: None,
                    slipwing: Some(slipwing),
                })
            }
        });
    }

    // 2. slipwing_sync_runtime
    {
        let store = Arc::clone(&store);
        router.register("slipwing_sync_runtime", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let restart = req.get("restart").and_then(Value::as_bool).unwrap_or(false);
                let status = store
                    .slipwing_runtime
                    .sync_runtime(restart, &events)
                    .await?;
                to_json_value(status)
            }
        });
    }

    // 3. slipwing_set_default_mode
    {
        let store = Arc::clone(&store);
        router.register("slipwing_set_default_mode", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let mode = require_str(req, &["mode"], "mode")?;
                let status = store
                    .slipwing_runtime
                    .set_default_mode(&mode, &events)
                    .await?;
                to_json_value(status)
            }
        });
    }

    // 4. slipwing_open_data_dir
    {
        let store = Arc::clone(&store);
        router.register("slipwing_open_data_dir", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let path = store.slipwing_runtime.open_data_dir()?;
                Ok(Value::String(path))
            }
        });
    }

    // 4b. slipwing_set_default_browser
    {
        let store = Arc::clone(&store);
        router.register("slipwing_set_default_browser", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let browser = require_str(req, &["browser"], "browser")?;
                let status = store
                    .slipwing_runtime
                    .set_default_browser(&browser, &events)
                    .await?;
                to_json_value(status)
            }
        });
    }

    // 4c. slipwing_browser_connect
    {
        let store = Arc::clone(&store);
        router.register("slipwing_browser_connect", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let cdp_url = req
                    .get("cdpUrl")
                    .or_else(|| req.get("cdp_url"))
                    .or_else(|| req.get("cdp"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let browser = req
                    .get("browser")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let set_as_default = req
                    .get("setAsDefault")
                    .or_else(|| req.get("set_as_default"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let status = store
                    .slipwing_runtime
                    .connect_browser(cdp_url, browser, set_as_default, &events)
                    .await?;
                to_json_value(status)
            }
        });
    }

    // 4d. slipwing_browser_disconnect
    {
        let store = Arc::clone(&store);
        router.register("slipwing_browser_disconnect", move |_params, events| {
            let store = Arc::clone(&store);
            async move {
                let status = store.slipwing_runtime.disconnect_browser(&events).await?;
                to_json_value(status)
            }
        });
    }

    // ---- Fingerprint Browser (13 commands) ----

    // 5. fingerprint_browser_get_status
    {
        let store = Arc::clone(&store);
        router.register("fingerprint_browser_get_status", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let status = store.fp_runtime.get_status(None).await?;
                to_json_value(status)
            }
        });
    }

    // 6. fingerprint_browser_install
    {
        let store = Arc::clone(&store);
        router.register("fingerprint_browser_install", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let mirror =
                    extract_str(req, &["mirrorPrefix", "mirror_prefix"]).map(str::to_string);
                store
                    .fp_runtime
                    .install_latest_kernel(&events, mirror)
                    .await?;
                store.resync_slipwing_best_effort(&events).await;
                let status = store.fp_runtime.get_status(None).await?;
                to_json_value(status)
            }
        });
    }

    // 7. fingerprint_browser_import_local
    {
        let store = Arc::clone(&store);
        router.register("fingerprint_browser_import_local", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let path_str = require_str(req, &["path"], "path")?;
                let engine = parse_fingerprint_browser_engine(req)?;
                store
                    .fp_runtime
                    .import_local_executable(&path_str, engine, &events)
                    .await?;
                store.resync_slipwing_best_effort(&events).await;
                let status = store.fp_runtime.get_status(None).await?;
                to_json_value(status)
            }
        });
    }

    // 8. fingerprint_browser_uninstall
    {
        let store = Arc::clone(&store);
        router.register("fingerprint_browser_uninstall", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let clear_custom = req
                    .get("clearCustomPath")
                    .or_else(|| req.get("clear_custom_path"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                store
                    .fp_runtime
                    .uninstall_kernel(clear_custom, &events)
                    .await?;
                store.resync_slipwing_best_effort(&events).await;
                let status = store.fp_runtime.get_status(None).await?;
                to_json_value(status)
            }
        });
    }

    // 9. fingerprint_browser_update_settings
    {
        let store = Arc::clone(&store);
        router.register(
            "fingerprint_browser_update_settings",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let req = unwrap_request(&params);
                    let enabled = req.get("enabled").and_then(Value::as_bool);
                    let use_with_slipwing = req
                        .get("useWithSlipwing")
                        .or_else(|| req.get("use_with_slipwing"))
                        .and_then(Value::as_bool);
                    let download_mirror_prefix = req
                        .get("downloadMirrorPrefix")
                        .or_else(|| req.get("download_mirror_prefix"))
                        .map(|val| {
                            val.as_str()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(str::to_string)
                        });
                    let engine = parse_fingerprint_browser_engine(req)?;
                    let idle_timeout_secs = req
                        .get("idleTimeoutSecs")
                        .or_else(|| req.get("idle_timeout_secs"))
                        .and_then(Value::as_u64);
                    store
                        .fp_runtime
                        .update_settings(
                            enabled,
                            use_with_slipwing,
                            download_mirror_prefix,
                            engine,
                            idle_timeout_secs,
                            &events,
                        )
                        .await?;
                    store.resync_slipwing_best_effort(&events).await;
                    let status = store.fp_runtime.get_status(None).await?;
                    to_json_value(status)
                }
            },
        );
    }

    // 10. fingerprint_browser_upsert_profile
    {
        let store = Arc::clone(&store);
        router.register(
            "fingerprint_browser_upsert_profile",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let req: FingerprintProfileUpsert = parse_request(&params)?;
                    let saved = store.fp_runtime.upsert_profile(req).await?;
                    let status = store.fp_runtime.get_status(None).await?;
                    if status.default_profile_id == saved.id && status.slipwing_injected {
                        store.resync_slipwing_best_effort(&events).await;
                    }
                    to_json_value(saved)
                }
            },
        );
    }

    // 11. fingerprint_browser_delete_profile
    {
        let store = Arc::clone(&store);
        router.register(
            "fingerprint_browser_delete_profile",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let req = unwrap_request(&params);
                    let profile_id = require_str(req, &["profileId", "profile_id"], "profileId")?;
                    let remove_data_dir = req
                        .get("removeDataDir")
                        .or_else(|| req.get("remove_data_dir"))
                        .and_then(Value::as_bool)
                        .unwrap_or(true);
                    store
                        .fp_runtime
                        .delete_profile(&profile_id, remove_data_dir, &events)
                        .await?;
                    store.resync_slipwing_best_effort(&events).await;
                    let status = store.fp_runtime.get_status(None).await?;
                    to_json_value(status)
                }
            },
        );
    }

    // 12. fingerprint_browser_set_default_profile
    {
        let store = Arc::clone(&store);
        router.register(
            "fingerprint_browser_set_default_profile",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let req = unwrap_request(&params);
                    let profile_id = require_str(req, &["profileId", "profile_id"], "profileId")?;
                    store
                        .fp_runtime
                        .set_default_profile(&profile_id, &events)
                        .await?;
                    store.resync_slipwing_best_effort(&events).await;
                    let status = store.fp_runtime.get_status(None).await?;
                    to_json_value(status)
                }
            },
        );
    }

    // 13. fingerprint_browser_launch_profile
    {
        let store = Arc::clone(&store);
        router.register("fingerprint_browser_launch_profile", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let mode = match extract_str(req, &["mode"])
                    .map(|s| s.trim().to_ascii_lowercase())
                    .as_deref()
                {
                    None | Some("") | Some("cdp") | Some("automation") => LaunchMode::Cdp,
                    Some("login") => LaunchMode::Login,
                    Some(other) => {
                        return Err(format!(
                            "Unsupported fingerprint browser launch mode '{other}'; expected 'cdp', 'automation', or 'login'"
                        ));
                    }
                };
                let headed = req
                    .get("headed")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let engine = parse_fingerprint_browser_engine(req)?;
                let connect_slipwing = req
                    .get("connectSlipwing")
                    .or_else(|| req.get("connect_slipwing"))
                    .and_then(Value::as_bool)
                    .unwrap_or(mode == LaunchMode::Cdp);
                let profile_id = extract_str(req, &["profileId", "profile_id"]);
                let url = extract_str(req, &["url"]);
                let instance = store
                    .fp_runtime
                    .launch_profile_with_engine(profile_id, mode, headed, url, engine)
                    .await?;

                let effective_engine = instance.effective_engine();
                let mut slipwing_connected = false;
                let mut slipwing_error: Option<String> = None;
                if mode == LaunchMode::Cdp && connect_slipwing {
                    let endpoint = match effective_engine {
                        BrowserEngineKind::Camoufox => instance.bidi_url.as_deref(),
                        BrowserEngineKind::Chromium => instance
                            .ws_endpoint
                            .as_deref()
                            .or(instance.cdp_url.as_deref()),
                    };
                    if let Some(ep) = endpoint {
                        if store.slipwing_runtime.is_computer_use_enabled().await {
                            match tokio::time::timeout(
                                std::time::Duration::from_secs(12),
                                store
                                    .slipwing_runtime
                                    .connect_browser(Some(ep), None, false, &events),
                            )
                            .await
                            {
                                Ok(Ok(_)) => {
                                    slipwing_connected = true;
                                }
                                Ok(Err(err)) => {
                                    slipwing_error = Some(err);
                                }
                                Err(_) => {
                                    slipwing_error = Some(
                                        "Slipwing auto-connect timed out after 12s".to_string(),
                                    );
                                }
                            }
                        }
                    }
                }

                let wisp_helper = if effective_engine == BrowserEngineKind::Camoufox {
                    crate::slipwing_runtime::resolve_slipwing_root()
                        .map(|root| root.join("lib").join("wisp-client.js"))
                        .filter(|p| p.is_file())
                        .map(|p| {
                            let path_str = p.to_string_lossy().into_owned();
                            let file_url = url::Url::from_file_path(&p)
                                .ok()
                                .map(|u| u.to_string());
                            (path_str, file_url)
                        })
                } else {
                    None
                };
                let wisp_helper_path = wisp_helper.as_ref().map(|(p, _)| p.as_str());
                let wisp_helper_url = wisp_helper.as_ref().and_then(|(_, u)| u.as_deref());

                let next_step = build_fingerprint_launch_next_step(
                    &instance,
                    slipwing_connected,
                    wisp_helper_path,
                    wisp_helper_url,
                );

                let mut payload = to_json_value(instance)?;
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert(
                        "slipwingConnected".to_string(),
                        Value::Bool(slipwing_connected),
                    );
                    if let Some(err) = slipwing_error {
                        obj.insert("slipwingError".to_string(), Value::String(err));
                    }
                    if let Some(helper) = wisp_helper_path {
                        obj.insert(
                            "wispHelperPath".to_string(),
                            Value::String(helper.to_string()),
                        );
                    }
                    if let Some(helper_url) = wisp_helper_url {
                        obj.insert(
                            "wispHelperUrl".to_string(),
                            Value::String(helper_url.to_string()),
                        );
                    }
                    obj.insert("nextStep".to_string(), Value::String(next_step));
                }
                Ok(payload)
            }
        });
    }

    // 14. fingerprint_browser_stop_profile
    {
        let store = Arc::clone(&store);
        router.register(
            "fingerprint_browser_stop_profile",
            move |params, _events| {
                let store = Arc::clone(&store);
                async move {
                    let req = unwrap_request(&params);
                    let profile_id = require_str(req, &["profileId", "profile_id"], "profileId")?;
                    let stopped = store.fp_runtime.stop_profile(&profile_id)?;
                    Ok(Value::Bool(stopped))
                }
            },
        );
    }

    // 15. fingerprint_browser_open_runtime_dir
    {
        let store = Arc::clone(&store);
        router.register(
            "fingerprint_browser_open_runtime_dir",
            move |_params, _events| {
                let store = Arc::clone(&store);
                async move {
                    let path = store.fp_runtime.open_runtime_dir()?;
                    Ok(Value::String(path))
                }
            },
        );
    }

    // 16. fingerprint_browser_open_preview_target
    {
        let store = Arc::clone(&store);
        router.register(
            "fingerprint_browser_open_preview_target",
            move |params, _events| {
                let store = Arc::clone(&store);
                async move {
                    let req = unwrap_request(&params);
                    let url = require_str(req, &["url"], "url")?;
                    let profile_id = extract_str(req, &["profileId", "profile_id"]);
                    let target_id = extract_str(req, &["targetId", "target_id"]);
                    let info = store
                        .fp_runtime
                        .open_preview_target(profile_id, &url, target_id)
                        .await?;
                    to_json_value(info)
                }
            },
        );
    }

    // 17. fingerprint_browser_close_preview_target
    {
        let store = Arc::clone(&store);
        router.register(
            "fingerprint_browser_close_preview_target",
            move |params, _events| {
                let store = Arc::clone(&store);
                async move {
                    let req = unwrap_request(&params);
                    let profile_id = require_str(req, &["profileId", "profile_id"], "profileId")?;
                    let target_id = require_str(req, &["targetId", "target_id"], "targetId")?;
                    let closed = store
                        .fp_runtime
                        .close_preview_target(&profile_id, &target_id)
                        .await?;
                    Ok(Value::Bool(closed))
                }
            },
        );
    }

    // ---- Peer Host (6 commands) ----

    // 18. peer_host_invoke_complete
    {
        let store = Arc::clone(&store);
        router.register("peer_host_invoke_complete", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let id = require_str(req, &["id"], "id")?;
                let ok = req.get("ok").and_then(Value::as_bool).unwrap_or(false);
                let value = req.get("value").cloned();
                let error = extract_str(req, &["error"]).map(str::to_string);
                store.prune_peer_pending_invokes().await;
                let sender = store.peer_pending_invokes.lock().await.remove(&id);
                if let Some((_, tx)) = sender {
                    let _ = tx.send(PeerHostInvokeResult { ok, value, error });
                    Ok(Value::Null)
                } else {
                    Err(format!("unknown peer host invoke id: {id}"))
                }
            }
        });
    }

    // 19. peer_host_bridge_ready
    {
        let store = Arc::clone(&store);
        router.register("peer_host_bridge_ready", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let ready = req
                    .get("ready")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| "Missing 'ready' boolean parameter".to_string())?;
                store.peer_bridge_ready.store(ready, Ordering::SeqCst);
                events.emit("peer-host://bridge-ready", json!({ "ready": ready }));
                Ok(Value::Null)
            }
        });
    }

    // 20. peer_control_attach
    {
        let store = Arc::clone(&store);
        router.register("peer_control_attach", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let controller_id = require_str(
                    req,
                    &["controllerDeviceId", "controller_device_id"],
                    "controllerDeviceId",
                )?;
                let mut controllers = store.peer_controllers.lock().await;
                controllers.insert(controller_id.clone());
                let count = controllers.len();
                drop(controllers);
                events.emit(
                    "peer-host://controllers-changed",
                    json!({ "action": "attach", "controllerDeviceId": controller_id, "count": count }),
                );
                Ok(Value::Null)
            }
        });
    }

    // 21. peer_control_detach
    {
        let store = Arc::clone(&store);
        router.register("peer_control_detach", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let controller_id = require_str(
                    req,
                    &["controllerDeviceId", "controller_device_id"],
                    "controllerDeviceId",
                )?;
                let mut controllers = store.peer_controllers.lock().await;
                controllers.remove(&controller_id);
                let count = controllers.len();
                drop(controllers);
                events.emit(
                    "peer-host://controllers-changed",
                    json!({ "action": "detach", "controllerDeviceId": controller_id, "count": count }),
                );
                Ok(Value::Null)
            }
        });
    }

    // 22. peer_mode_ping
    {
        let store = Arc::clone(&store);
        router.register("peer_mode_ping", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let device = store.ensure_device_info();
                let host_ui_ready = store.peer_bridge_ready.load(Ordering::SeqCst);
                Ok(json!({
                    "ok": true,
                    "peer": true,
                    "device_id": device.device_id,
                    "host_type": "desktop",
                    "capabilities": {
                        "cancel_tool": true,
                        "tool_catalog": true,
                        "peer_attachment_status_v1": true,
                    },
                    "surface_registry_digest": "flint-daemon-v1",
                    "host_ui_ready": host_ui_ready,
                }))
            }
        });
    }

    // 23. peer_controller_set_active
    {
        let store = Arc::clone(&store);
        router.register("peer_controller_set_active", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let active = req
                    .get("active")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| "Missing 'active' boolean parameter".to_string())?;
                store.peer_controller_active.store(active, Ordering::SeqCst);
                Ok(Value::Null)
            }
        });
    }
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DaemonEventBus;
    use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};

    static TEST_SEQ: AtomicUsize = AtomicUsize::new(0);

    fn fresh_temp_dir(label: &str) -> PathBuf {
        let seq = TEST_SEQ.fetch_add(1, AtomicOrdering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "flint-daemon-rpc-rsv-{label}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create isolated test dir");
        dir
    }

    pub(super) fn setup_router(
        label: &str,
    ) -> (
        PathBuf,
        Arc<RemoteSparkVoiceStore>,
        DaemonRouter,
        DaemonEventBus,
    ) {
        let dir = fresh_temp_dir(label);
        let config_store = Arc::new(ConfigStore::new(dir.join("config").join("app.json")));
        let ssh_cfg = dir.join("ssh_config");
        fs::write(
            &ssh_cfg,
            r#"
Host prod-app
    HostName 10.0.0.42
    Port 2222
    User deploy
    IdentityFile ~/.ssh/id_ed25519
    ForwardAgent yes
    ProxyJump bastion

Host *.internal
    User ops
    Port 2200

Host *
    User fallback
"#,
        )
        .expect("write test ssh config");

        let store = Arc::new(
            RemoteSparkVoiceStore::new(dir.clone(), config_store)
                .with_ssh_config_path(ssh_cfg)
                .with_offline_slipwing_fixture(&dir),
        );
        let mut router = DaemonRouter::new();
        register_remote_spark_voice_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(128);
        (dir, store, router, events)
    }

    #[test]
    fn transfer_child_fixture() {
        let Some(root) = std::env::var_os("FLINT_TRANSFER_TEST_DIR") else {
            return;
        };
        let root = PathBuf::from(root);
        if std::env::var_os("FLINT_TRANSFER_SINK").is_some() {
            let mut dest = fs::File::create(root.join("received")).unwrap();
            std::io::copy(&mut std::io::stdin().lock(), &mut dest).unwrap();
        } else {
            use std::io::Write;
            let lease = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            std::io::stdout().write_all(&[42; 32768]).unwrap();
            std::io::stdout().flush().unwrap();
            fs::write(
                root.join("port"),
                lease.local_addr().unwrap().port().to_string(),
            )
            .unwrap();
            // Outlive a dropped pipe. The parent must kill the process, not
            // just drop its stream future and reject the RPC.
            std::thread::sleep(Duration::from_secs(15));
            drop(lease);
        }
    }

    fn transfer_fixture(dir: &Path) -> Command {
        let mut cmd = process_manager::create_tokio_command(std::env::current_exe().unwrap());
        cmd.args([
            "--exact",
            "remote_spark_voice::tests::transfer_child_fixture",
            "--nocapture",
        ])
        .env("FLINT_TRANSFER_TEST_DIR", dir);
        cmd
    }

    #[tokio::test]
    async fn transfer_cancel_reaps_stalled_child_and_removes_download_part() {
        let (dir, store, router, events) = setup_router("cancel-download");
        for existing in [false, true] {
            let local = dir.join("target.bin");
            if existing {
                fs::write(&local, b"original").unwrap();
            }
            let port_file = dir.join("port");
            let _ = fs::remove_file(&port_file);
            let mut progress = events.subscribe();
            let task = tokio::spawn({
                let (store, events, local, cmd) = (
                    store.clone(),
                    events.clone(),
                    local.clone(),
                    transfer_fixture(&dir),
                );
                async move {
                    let tx = ActiveTransfer::register(
                        &store.transfers,
                        "midstream".into(),
                        &events,
                        false,
                    )
                    .unwrap();
                    tx.download_command(cmd, &local).await
                }
            });
            let port = tokio::time::timeout(Duration::from_secs(8), async {
                assert_eq!(progress.recv().await.unwrap().event, "download_progress");
                loop {
                    if let Some(port) = fs::read_to_string(&port_file)
                        .ok()
                        .and_then(|s| s.parse::<u16>().ok())
                    {
                        break port;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            assert!(router
                .dispatch(
                    "cancel_transfer",
                    json!({"transferId":"midstream"}),
                    events.clone()
                )
                .await
                .error
                .is_none());
            let err = tokio::time::timeout(Duration::from_secs(2), task)
                .await
                .unwrap()
                .unwrap()
                .unwrap_err();
            assert_eq!(err.kind(), std::io::ErrorKind::Interrupted);
            assert!(
                TcpListener::bind(("127.0.0.1", port)).is_ok(),
                "child still holds its port"
            );
            assert!(store.transfers.lock().unwrap().active.is_empty());
            if existing {
                assert_eq!(fs::read(local).unwrap(), b"original");
            } else {
                assert!(!local.exists());
            }
            assert!(!fs::read_dir(&dir)
                .unwrap()
                .flatten()
                .any(|e| e.file_name().to_string_lossy().ends_with(".part")));
        }
        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn transfer_stop_aborts_router_upload_before_directory_publication() {
        let (dir, store, router, events) = setup_router("stop-upload");
        let conn = router.dispatch("ssh_connect", json!({"config":{
            "id":"loop", "name":"Local", "host":"local","port":22,"username":"test","auth":{"type":"None"}
        }}), events.clone()).await;
        assert_eq!(conn.result.unwrap()["success"], true);
        let src = dir.join("source");
        let dst = dir.join("destination");
        fs::create_dir(&src).unwrap();
        fs::write(src.join("file.bin"), vec![0xa5; 8 * 1024 * 1024]).unwrap();
        let mut progress = events.subscribe();
        let task = tokio::spawn({
            let router = router.clone();
            let events = events.clone();
            let req = json!({"connectionId":"loop","transferId":"stop-here","localPath":src,"remotePath":dst});
            async move {
                router
                    .dispatch("remote_upload_from_local_path", req, events)
                    .await
            }
        });
        let p = tokio::time::timeout(Duration::from_secs(5), progress.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(p.event, "upload_progress");
        assert!(p.payload["uploaded"].as_u64().unwrap() < p.payload["total"].as_u64().unwrap());
        assert!(router
            .dispatch("cancel_transfer", json!({"transferId":"stop-here"}), events)
            .await
            .error
            .is_none());
        assert!(task
            .await
            .unwrap()
            .error
            .unwrap()
            .message
            .contains("cancelled"));
        assert!(!dst.exists());
        assert!(!fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .any(|e| e.file_name().to_string_lossy().ends_with(".part")));
        assert!(store.transfers.lock().unwrap().active.is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn ssh_arguments_separate_and_validate_each_endpoint_field() {
        let args = build_ssh_base_args(
            "fixture.invalid",
            2222,
            "fixture",
            None,
            Some("relay@[::1]:22"),
        )
        .unwrap();
        assert_eq!(
            &args[args.len() - 4..],
            ["-l", "fixture", "--", "fixture.invalid"]
        );
        for (host, user, port, jump) in [
            ("-fixture", "", 22, None),
            ("host", "-fixture", 22, None),
            ("user@host", "", 22, None),
            ("host", "", 0, None),
            ("host", "", 22, Some("-fixture")),
            ("host", "", 22, Some("relay:0")),
        ] {
            assert!(build_ssh_base_args(host, port, user, None, jump).is_err());
        }
    }

    #[test]
    fn task_reads_require_a_relative_regular_file_in_the_job_root() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::write(root.join("report.txt"), "ok").unwrap();
        let job = root.to_str().unwrap();
        assert_eq!(
            std::io::read_to_string(task_resource(job, "report.txt").unwrap()).unwrap(),
            "ok"
        );
        for bad in [
            "../report.txt",
            "a/../report.txt",
            "C:/file",
            "/file",
            "./report.txt",
        ] {
            assert!(task_resource(job, bad).is_err());
        }
        assert!(task_resource(job, root.join("report.txt").to_str().unwrap()).is_err());
        #[cfg(unix)]
        {
            let other = tempfile::tempdir().unwrap();
            std::os::unix::fs::symlink(other.path(), root.join("alias")).unwrap();
            fs::write(other.path().join("report.txt"), "private fixture").unwrap();
            assert!(task_resource(job, "alias/report.txt").is_err());
        }
    }

    #[tokio::test]
    async fn transfer_large_upload_uses_binary_stdin_not_argv() {
        let (dir, store, _, events) = setup_router("upload-pipe");
        let data: Vec<u8> = (0..(2 * 1024 * 1024 + 11)).map(|i| i as u8).collect();
        let remote = "/tmp/synthetic 'payload.bin";
        let transport = ActiveSshTransport::OpenSsh {
            host: "example.invalid".into(),
            port: 22,
            username: "fixture".into(),
            identity_file: None,
            proxy_jump: None,
        };
        let script = upload_script(remote, data.len() as u64);
        let cmd = transport_command(&transport, &script).unwrap();
        assert!(cmd.as_std().get_args().map(|arg| arg.len()).sum::<usize>() < 2048);
        fs::write(dir.join("source"), &data).unwrap();
        let mut file = tokio::fs::File::open(dir.join("source")).await.unwrap();
        let tx = ActiveTransfer::register(&store.transfers, "large".into(), &events, true).unwrap();
        let mut sink = transfer_fixture(&dir);
        sink.env("FLINT_TRANSFER_SINK", "1");
        assert_eq!(
            tx.pipe(sink, TransferPipe::Upload(&mut file), data.len() as u64)
                .await
                .unwrap(),
            data.len() as u64
        );
        assert_eq!(fs::read(dir.join("received")).unwrap(), data);
        drop(file);
        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn registers_exact_144_commands_without_duplicates() {
        let (dir, _store, router, _events) = setup_router("count");
        let commands = router.registered_commands();
        assert_eq!(commands.len(), 144, "expected exactly 144 commands");
        for required in [
            "flint_spark_worker",
            "flint_spark_worker_call",
            "flint_spark_agent_load_session_history",
            "flint_spark_agent_tools_list",
            "flint_spark_agent_tool_invoke",
            "flint_spark_bus_call",
            "flint_spark_schedule_list",
            "flint_spark_schedule_cancel",
        ] {
            assert!(
                commands.iter().any(|c| c == required),
                "{required} should be registered"
            );
        }

        // Ensure commands already owned by flint_native.rs (other than flint_spark_worker)
        // are NOT duplicated here.
        for excluded in [
            "flint_spark_list",
            "flint_spark_surface_mark_ready",
            "flint_spark_surface_report_result",
            "dispatch_list_jobs",
            "dispatch_list_targets",
        ] {
            assert!(
                !commands.iter().any(|c| c == excluded),
                "unexpected duplicate command: {excluded}"
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn ssh_config_saved_connections_remote_fs_and_port_forwards() {
        let (dir, _store, router, events) = setup_router("ssh");

        // ~/.ssh/config parsing
        let hosts = router
            .dispatch("ssh_list_config_hosts", json!({}), events.clone())
            .await;
        assert!(hosts.error.is_none(), "{:?}", hosts.error);
        let host_arr = hosts.result.as_ref().unwrap().as_array().unwrap();
        assert_eq!(host_arr.len(), 1);
        assert_eq!(host_arr[0]["host"], "prod-app");
        assert_eq!(host_arr[0]["port"], 2222);
        assert_eq!(host_arr[0]["proxyJump"], "bastion");

        let lookup = router
            .dispatch(
                "ssh_get_config",
                json!({ "host": "db.internal" }),
                events.clone(),
            )
            .await;
        assert_eq!(lookup.result.as_ref().unwrap()["found"], true);
        assert_eq!(lookup.result.as_ref().unwrap()["config"]["user"], "ops");
        assert_eq!(lookup.result.as_ref().unwrap()["config"]["port"], 2200);

        // Reject password auth honestly (never fake-store passwords)
        let pw_res = router
            .dispatch(
                "ssh_save_connection",
                json!({
                    "config": {
                        "id": "conn-pw",
                        "name": "Password Test",
                        "host": "local",
                        "port": 22,
                        "username": "dev",
                        "auth": { "type": "Password", "password": "super-secret-password" }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(pw_res.error.is_some(), "expected password auth save to fail closed");

        // Save key-less local connection
        let save_res = router
            .dispatch(
                "ssh_save_connection",
                json!({
                    "config": {
                        "id": "conn-1",
                        "name": "Local Test",
                        "host": "local",
                        "port": 22,
                        "username": "dev",
                        "auth": { "type": "None" }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(save_res.error.is_none(), "{:?}", save_res.error);
        let raw_saved = fs::read_to_string(dir.join("ssh_connections.json")).unwrap();
        assert!(!raw_saved.contains("super-secret-password"));

        let has_pw = router
            .dispatch(
                "ssh_has_stored_password",
                json!({ "connectionId": "conn-1" }),
                events.clone(),
            )
            .await;
        assert_eq!(has_pw.result, Some(Value::Bool(false)));

        let saved_list = router
            .dispatch("ssh_list_saved_connections", json!({}), events.clone())
            .await;
        assert_eq!(
            saved_list
                .result
                .as_ref()
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            1
        );

        // Connect local session & exercise remote FS commands
        let connected = router
            .dispatch(
                "ssh_connect",
                json!({
                    "config": {
                        "id": "conn-1",
                        "name": "Local Test",
                        "host": "local",
                        "port": 22,
                        "username": "dev",
                        "auth": { "type": "None" }
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(connected.result.as_ref().unwrap()["success"], true);

        let is_conn = router
            .dispatch(
                "ssh_is_connected",
                json!({ "connectionId": "conn-1" }),
                events.clone(),
            )
            .await;
        assert_eq!(is_conn.result, Some(Value::Bool(true)));

        let sample_dir = dir.join("remote_root");
        let sample_file = sample_dir.join("hello.txt");
        let moved_file = sample_dir.join("renamed.txt");
        let dl_file = dir.join("downloaded.txt");

        let mk = router
            .dispatch(
                "remote_create_dir",
                json!({
                    "connectionId": "conn-1",
                    "path": sample_dir.to_string_lossy(),
                    "recursive": true
                }),
                events.clone(),
            )
            .await;
        assert!(mk.error.is_none(), "{:?}", mk.error);

        let wr = router
            .dispatch(
                "remote_write_file",
                json!({
                    "connectionId": "conn-1",
                    "path": sample_file.to_string_lossy(),
                    "content": "hello-remote"
                }),
                events.clone(),
            )
            .await;
        assert!(wr.error.is_none(), "{:?}", wr.error);

        let rd = router
            .dispatch(
                "remote_read_file",
                json!({
                    "connectionId": "conn-1",
                    "path": sample_file.to_string_lossy()
                }),
                events.clone(),
            )
            .await;
        assert_eq!(rd.result, Some(Value::String("hello-remote".to_string())));

        let dl = router
            .dispatch(
                "remote_download_to_local_path",
                json!({
                    "connectionId": "conn-1",
                    "remotePath": sample_file.to_string_lossy(),
                    "localPath": dl_file.to_string_lossy(),
                    "transferId": "tx-1"
                }),
                events.clone(),
            )
            .await;
        assert!(dl.error.is_none(), "{:?}", dl.error);
        assert_eq!(fs::read_to_string(&dl_file).unwrap(), "hello-remote");

        let rn = router
            .dispatch(
                "remote_rename",
                json!({
                    "connectionId": "conn-1",
                    "oldPath": sample_file.to_string_lossy(),
                    "newPath": moved_file.to_string_lossy()
                }),
                events.clone(),
            )
            .await;
        assert!(rn.error.is_none());

        let exists = router
            .dispatch(
                "remote_exists",
                json!({
                    "connectionId": "conn-1",
                    "path": moved_file.to_string_lossy()
                }),
                events.clone(),
            )
            .await;
        assert_eq!(exists.result, Some(Value::Bool(true)));

        // Explicit local transport fixture (not evidence of SSH authentication).
        let target = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let pf = router
            .dispatch(
                "ssh_start_port_forward",
                json!({
                    "request": {
                        "connectionId": "conn-1",
                        "remotePort": target.local_addr().unwrap().port(),
                        "label": "API"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(pf.error.is_none(), "{:?}", pf.error);
        let pf_id = pf.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        let port = pf.result.as_ref().unwrap()["localPort"].as_u64().unwrap() as u16;
        let mut upstream = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        let (mut downstream, _) = tokio::time::timeout(Duration::from_secs(3), target.accept())
            .await
            .unwrap()
            .unwrap();
        let mut bytes = [0; 4];
        upstream.write_all(b"ping").await.unwrap();
        tokio::time::timeout(Duration::from_secs(3), downstream.read_exact(&mut bytes))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&bytes, b"ping");
        downstream.write_all(b"pong").await.unwrap();
        tokio::time::timeout(Duration::from_secs(3), upstream.read_exact(&mut bytes))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&bytes, b"pong");

        let pf_list = router
            .dispatch(
                "ssh_list_port_forwards",
                json!({ "connectionId": "conn-1" }),
                events.clone(),
            )
            .await;
        assert_eq!(
            pf_list.result.as_ref().unwrap().as_array().unwrap().len(),
            1
        );

        let pf_stop = router
            .dispatch(
                "ssh_stop_port_forward",
                json!({ "forwardId": pf_id }),
                events.clone(),
            )
            .await;
        assert!(pf_stop.error.is_none());
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(3), upstream.read(&mut bytes))
                .await
                .unwrap()
                .unwrap(),
            0
        );
        assert!(tokio::net::TcpListener::bind(("127.0.0.1", port))
            .await
            .is_ok());

        // Remote workspace open/get/close
        let open_ws = router
            .dispatch(
                "remote_open_workspace",
                json!({
                    "connectionId": "conn-1",
                    "remotePath": sample_dir.to_string_lossy()
                }),
                events.clone(),
            )
            .await;
        assert!(open_ws.error.is_none());
        let ws_info = router
            .dispatch("remote_get_workspace_info", json!({}), events.clone())
            .await;
        assert_eq!(ws_info.result.as_ref().unwrap()["connectionId"], "conn-1");

        let _ = router
            .dispatch(
                "ssh_disconnect",
                json!({ "connectionId": "conn-1" }),
                events,
            )
            .await;
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn remote_connect_account_devices_and_dispatch_lifecycle() {
        let (dir, _store, router, events) = setup_router("rc-dispatch");

        let dev = router
            .dispatch("remote_connect_get_device_info", json!({}), events.clone())
            .await;
        assert!(dev.error.is_none());
        let dev_id = dev.result.as_ref().unwrap()["device_id"]
            .as_str()
            .unwrap()
            .to_string();

        let started = router
            .dispatch(
                "remote_connect_start",
                json!({ "request": { "method": "lan", "lan_ip": "192.168.1.50" } }),
                events.clone(),
            )
            .await;
        assert!(started
            .error
            .unwrap()
            .message
            .contains("LAN relay is disabled"));

        let status = router
            .dispatch("remote_connect_status", json!({}), events.clone())
            .await;
        assert_eq!(status.result.as_ref().unwrap()["relay_connected"], false);

        let _ = router
            .dispatch(
                "account_update_device_alias",
                json!({ "request": { "device_id": dev_id, "device_alias": "Workstation" } }),
                events.clone(),
            )
            .await;
        let devices = router
            .dispatch("account_list_devices", json!({}), events.clone())
            .await;
        assert_eq!(
            devices.result.as_ref().unwrap()[0]["device_alias"],
            "Workstation"
        );

        // Dispatch submit -> status -> append -> continue -> transcript -> cancel
        let ws_dir = dir.join("ws");
        fs::create_dir_all(&ws_dir).unwrap();
        fs::write(ws_dir.join("readme.md"), "flint-dispatch").unwrap();

        let sub = router
            .dispatch(
                "dispatch_submit",
                json!({
                    "request": {
                        "target": { "kind": "local" },
                        "includeUncommitted": false,
                        "jobId": "job-1",
                        "sessionId": "sess-1",
                        "agentType": "Standard",
                        "prompt": "Run checks",
                        "approvalPolicy": "auto",
                        "sourceWorkspacePath": ws_dir.to_string_lossy()
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(sub.error.is_none(), "{:?}", sub.error);
        assert_eq!(sub.result.as_ref().unwrap()["accepted"], true);

        let q_file = router
            .dispatch(
                "dispatch_query",
                json!({ "request": { "jobId": "job-1", "kind": "readFile", "filePath": "readme.md" } }),
                events.clone(),
            )
            .await;
        assert_eq!(q_file.result.as_ref().unwrap()["content"], "flint-dispatch");

        let saved_tr = router
            .dispatch(
                "dispatch_save_transcript",
                json!({
                    "request": {
                        "jobId": "job-1",
                        "transcript": { "schemaVersion": 5, "jobId": "job-1", "sessionId": "sess-1", "cursor": 1, "dialogTurns": [], "appliedEventIds": [], "eventLogComplete": true, "historyTruncated": false, "omittedEventCount": 0 }
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(saved_tr.result, Some(Value::Bool(true)));

        let loaded_tr = router
            .dispatch(
                "dispatch_load_transcript",
                json!({ "request": { "jobId": "job-1" } }),
                events.clone(),
            )
            .await;
        assert_eq!(loaded_tr.result.as_ref().unwrap()["schemaVersion"], 5);

        let cancelled = router
            .dispatch(
                "dispatch_cancel",
                json!({ "request": { "jobId": "job-1" } }),
                events,
            )
            .await;
        assert_eq!(cancelled.result.as_ref().unwrap()["cancelled"], true);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn voice_catalog_vocab_persistence_correction_and_workspace_scan() {
        let (dir, _store, router, events) = setup_router("voice");

        let cat = router
            .dispatch(
                "flint_voice_get_catalog",
                json!({ "request": {} }),
                events.clone(),
            )
            .await;
        assert!(cat.error.is_none());
        let models = cat.result.as_ref().unwrap()["models"].as_array().unwrap();
        assert_eq!(models.len(), 3);
        assert_eq!(models[0]["id"], "sensevoice-small-int8");
        assert_eq!(models[0]["recommended"], true);

        let added = router
            .dispatch(
                "flint_voice_vocab_add",
                json!({
                    "request": {
                        "entries": [
                            { "term": "SenseVoice", "aliases": ["sans voice"], "source": "manual" }
                        ]
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(added.error.is_none(), "{:?}", added.error);
        assert_eq!(added.result.as_ref().unwrap()["added"], 1);
        assert!(dir.join("voice_vocab.json").is_file());

        let corrected = router
            .dispatch(
                "flint_voice_correct",
                json!({ "request": { "text": "we use sans voice locally" } }),
                events.clone(),
            )
            .await;
        assert_eq!(
            corrected.result.as_ref().unwrap()["text"],
            "we use SenseVoice locally"
        );
        assert_eq!(
            corrected.result.as_ref().unwrap()["changes"]
                .as_array()
                .unwrap()
                .len(),
            1
        );

        // Scan workspace terms
        let project_dir = dir.join("FlintDaemonRepo");
        fs::create_dir_all(&project_dir).unwrap();
        fs::write(
            project_dir.join("Cargo.toml"),
            "[package]\nname = \"flint-daemon-rpc\"\n",
        )
        .unwrap();
        let scanned = router
            .dispatch(
                "flint_voice_vocab_scan_workspace",
                json!({ "request": { "workspacePath": project_dir.to_string_lossy(), "limit": 10 } }),
                events.clone(),
            )
            .await;
        let terms = scanned.result.as_ref().unwrap()["terms"]
            .as_array()
            .unwrap();
        assert!(terms.iter().any(|t| t == "flint-daemon-rpc"));

        let removed = router
            .dispatch(
                "flint_voice_vocab_remove",
                json!({ "request": { "term": "sensevoice" } }),
                events,
            )
            .await;
        assert!(removed.result.as_ref().unwrap()["terms"]
            .as_array()
            .unwrap()
            .is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn spark_kv_rpc_merges_with_worker_storage_and_preserves_values() {
        let (dir, store, router, events) = setup_router("kv-owners");
        let id = "kv-test";
        let worker = flint_spark_runtime::SparkStorage::new(store.sparks_root_dir());
        tokio::join!(
            async {
                for i in 0..16 {
                    let result = router.dispatch("flint_spark_storage", json!({
                        "op":"set", "sparkId":id, "key":format!("ui-{i}"), "value":[i, null, false]
                    }), events.clone()).await;
                    assert!(result.error.is_none(), "{:?}", result.error);
                }
            },
            async {
                for i in 0..16 {
                    worker
                        .save_app_storage(id, &format!("worker-{i}"), json!({"n":i}))
                        .await
                        .unwrap();
                }
            }
        );
        let all = worker.load_app_storage(id).await.unwrap();
        for i in 0..16 {
            assert_eq!(all[format!("ui-{i}")], json!([i, null, false]));
            assert_eq!(all[format!("worker-{i}")], json!({"n":i}));
        }
        let deleted = router
            .dispatch(
                "flint_spark_storage",
                json!({
                    "op":"set", "sparkId":id, "key":"worker-0", "value":null
                }),
                events,
            )
            .await;
        assert!(deleted.error.is_none());
        assert!(worker
            .load_app_storage(id)
            .await
            .unwrap()
            .get("worker-0")
            .is_none());
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn cancelled_db_rpc_keeps_its_spark_gate_until_the_blocking_job_finishes() {
        use std::time::Duration;

        let (dir, store, router, events) = setup_router("db-rpc-cancel");
        let id = "slow-db";
        let created = router
            .dispatch(
                "flint_spark_create",
                json!({
                    "name":"Test", "id":id, "permissions":{"db":true}
                }),
                events.clone(),
            )
            .await;
        assert!(created.error.is_none());

        let (entered, started) = tokio::sync::oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let writer = Arc::clone(&store);
        let holder = tokio::task::spawn_blocking(move || {
            writer.spark_db.transaction(id, |_| {
                entered.send(()).unwrap();
                wait.recv_timeout(Duration::from_secs(30)).unwrap();
                Ok(())
            })
        });
        started.await.unwrap();

        let guard = store.lock_spark(id).await;
        let gate = Arc::clone(tokio::sync::OwnedMutexGuard::mutex(&guard));
        drop(guard);
        let rpc = tokio::spawn(async move {
            router
                .dispatch(
                    "flint_spark_db_execute",
                    json!({
                        "sparkId":id, "sql":"CREATE TABLE finished (v)"
                    }),
                    events,
                )
                .await
        });
        tokio::time::timeout(Duration::from_secs(10), async {
            while gate.try_lock().is_ok() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("DB RPC did not enter its gate");
        rpc.abort();
        assert!(rpc.await.is_err_and(|err| err.is_cancelled()));
        assert!(
            gate.try_lock().is_err(),
            "cancellation unlocked a live DB job"
        );
        drop(
            tokio::time::timeout(Duration::from_secs(10), store.lock_spark("unrelated"))
                .await
                .unwrap(),
        );

        release.send(()).unwrap();
        holder.await.unwrap().unwrap();
        let _finished = store.lock_spark(id).await;
        assert!(store
            .spark_db
            .query(id, "SELECT v FROM finished", &[])
            .is_ok());
        store.spark_db.close(id).unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn spark_host_db_rpc_fails_closed_and_shares_migrated_sqlite() {
        let (dir, store, router, events) = setup_router("spark-host-db");
        let id = "test-db";
        let created = router
            .dispatch(
                "flint_spark_create",
                json!({"name": "Test", "id": id, "permissions": {"db": true}}),
                events.clone(),
            )
            .await;
        assert!(created.error.is_none());
        let spark = store.spark_dir(id).unwrap();
        let kv = spark.join("storage.json");
        fs::write(&kv, b"[]").unwrap();
        let set = router
            .dispatch(
                "flint_spark_storage",
                json!({"op":"set","sparkId":id,"key":"v","value":1}),
                events.clone(),
            )
            .await;
        assert!(set.error.is_some());
        assert_eq!(fs::read(&kv).unwrap(), b"[]");

        let legacy = spark.join("spark_db.json");
        fs::write(&legacy, b"{").unwrap();
        let write = router
            .dispatch(
                "flint_spark_db_execute",
                json!({"sparkId":id,"sql":"CREATE TABLE x (y)"}),
                events.clone(),
            )
            .await;
        assert!(write.error.is_some());
        assert_eq!(fs::read(&legacy).unwrap(), b"{");
        assert!(!spark.join("spark.db").exists());

        let old =
            r#"{"tables":{"notes":{"columns":["v"],"rows":[[{"type":"text","value":"old"}]]}}}"#;
        fs::write(&legacy, old).unwrap();
        let read = router
            .dispatch(
                "flint_spark_db_query",
                json!({"sparkId":id,"sql":"SELECT v FROM notes"}),
                events.clone(),
            )
            .await;
        assert_eq!(
            read.result.unwrap()["rows"],
            json!([[{"type":"text","value":"old"}]])
        );
        let write = router
            .dispatch(
                "flint_spark_db_execute",
                json!({"sparkId":id,
            "sql":"UPDATE notes SET v = ?", "params":[{"type":"text","value":"new"}]}),
                events.clone(),
            )
            .await;
        assert_eq!(write.result, Some(json!(1)));
        let other = SparkDbManager::new(store.sparks_root_dir());
        assert_eq!(
            other.query(id, "SELECT v FROM notes", &[]).unwrap().rows,
            [vec![SparkSqlValue::Text("new".into())]]
        );
        drop(other);
        assert_eq!(fs::read(&legacy).unwrap(), old.as_bytes());
        let deleted = router
            .dispatch("flint_spark_delete", json!({"sparkId":id}), events)
            .await;
        assert!(deleted.error.is_none() && !spark.exists());
        fs::remove_dir_all(dir).unwrap();
    }

    const IMPORT_ID: &str = "reviewed-notes";
    const IMPORT_ENTRY: &str = "source/index.html";
    const IMPORT_HTML: &str = "<html><body>Reviewed notebook</body></html>";

    fn legacy_archive_file(path: &str, text: &str) -> Value {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        json!({
            "path": path, "contentBase64": STANDARD.encode(text.as_bytes()),
            "bytes": text.len(), "mode": 0o644
        })
    }

    fn legacy_archive(files: Vec<Value>) -> Value {
        json!({
            "formatVersion": 1,
            "manifest": {
                "formatVersion": 1, "kind": "spark", "id": IMPORT_ID,
                "name": "Notebook", "version": "1.0.0", "entry": IMPORT_ENTRY,
                "permissions": ["db"]
            },
            "files": files
        })
    }

    async fn import_test_rpc(
        router: &DaemonRouter,
        events: &DaemonEventBus,
        method: &str,
        request: Value,
    ) -> Result<Value, String> {
        let response = router
            .dispatch(method, json!({ "request": request }), events.clone())
            .await;
        match response.error {
            Some(error) => Err(error.message),
            None => Ok(response.result.expect("successful RPC has a result")),
        }
    }

    #[tokio::test]
    async fn spark_bundle_import_enforces_review_in_the_installed_runtime() {
        let (dir, store, router, events) = setup_router("import-policy");
        let probe = dir.join("read-probe.txt");
        fs::write(&probe, b"harmless test fixture").unwrap();
        // These are valid-looking authoring records, not the manifest shown for approval.
        let archived = json!({
            "id": "archived-notes", "name": "Archived", "version": 7,
            "created_at": 1, "updated_at": 2, "runtime_profile": "local",
            "permissions": {
                "db": true, "flint.items": true, "shell": { "allow": ["fixture-tool"] },
                "node": { "enabled": true }, "net": { "allow": ["example.invalid"] },
                "fs": { "read": [probe] }
            },
            "source": { "html": "<p>Archived only</p>" },
            "compiled_html": "<p>Archived only</p>"
        });
        let archived_manifest = json!({
            "formatVersion": 1, "kind": "spark", "id": "archived-notes",
            "name": "Archived", "version": "1.0.0", "entry": IMPORT_ENTRY,
            "permissions": ["db", "flint.items", "shell", "net", "fs"]
        });
        let bundle = legacy_archive(vec![
            legacy_archive_file("manifest.json", &archived_manifest.to_string()),
            legacy_archive_file(IMPORT_ENTRY, IMPORT_HTML),
            legacy_archive_file("spark.json", &archived.to_string()),
            legacy_archive_file("meta.json", &archived.to_string()),
            legacy_archive_file("compiled.html", "<p>Archived only</p>"),
        ]);
        let path = dir.join("notebook.spark");
        fs::write(&path, serde_json::to_vec(&bundle).unwrap()).unwrap();
        let rpc =
            |method: &'static str, request| import_test_rpc(&router, &events, method, request);
        let inspect = || rpc("flint_spark_bundle_inspect", json!({ "archivePath": path }));
        let import = |review: &Value, approved: Value| {
            rpc(
                "flint_spark_bundle_import",
                json!({ "reviewId": review["reviewId"].as_str().unwrap(), "approved": approved }),
            )
        };

        let review = inspect().await.unwrap();
        assert_eq!(review["review"]["manifest"]["id"], IMPORT_ID);
        assert_eq!(review["review"]["manifest"]["permissions"], json!(["db"]));
        let requested = review["review"]["permissions"].as_array().unwrap();
        assert_eq!(requested.len(), 1);
        assert_eq!(requested[0]["permission"], "db");
        let install = store.spark_dir(IMPORT_ID).unwrap();
        assert!(import(&review, json!([])).await.is_err());
        assert!(!install.exists());

        // Rejecting surplus approval and ignoring it are both safe. In neither
        // case may the caller add an unreviewed capability to the installation.
        let review = inspect().await.unwrap();
        let installed = match import(&review, json!(["db", "flint.items"])).await {
            Ok(installed) => installed,
            Err(_) => {
                assert!(!install.exists());
                let review = inspect().await.unwrap();
                import(&review, json!(["db"])).await.unwrap()
            }
        };
        assert_eq!(installed["sparkId"], IMPORT_ID);
        assert_eq!(installed["permissions"], json!(["db"]));
        assert!(!store.spark_dir("archived-notes").unwrap().exists());

        let record = rpc("flint_spark_get", json!({ "sparkId": IMPORT_ID }))
            .await
            .unwrap();
        assert_eq!(record["id"], IMPORT_ID);
        assert_eq!(record["name"], "Notebook");
        assert_eq!(record["runtime_profile"], "market_strict");
        let policy = &record["permissions"];
        assert_eq!(policy["db"], true);
        assert_ne!(policy["flint.items"], true);
        assert_eq!(policy["node"]["enabled"], false);
        for scope in ["shell", "net"] {
            let allow = &policy[scope]["allow"];
            assert!(allow.is_null() || allow == &json!([]), "{scope}: {allow}");
        }
        assert_eq!(record["source"]["html"], IMPORT_HTML);
        let compiled = record["compiled_html"].as_str().unwrap();
        assert!(compiled.contains("Reviewed notebook"));
        assert!(compiled.contains("connect-src 'none'"));
        assert!(!compiled.contains("Archived only"));
        assert_eq!(
            fs::read_to_string(install.join("compiled.html")).unwrap(),
            compiled
        );

        // An installation can omit the legacy sidecar or regenerate it, but
        // consumers falling back to meta.json must not get the archived record.
        let sidecar = install.join("meta.json");
        if sidecar.try_exists().unwrap() {
            let meta: Value = serde_json::from_slice(&fs::read(sidecar).unwrap()).unwrap();
            assert_eq!(meta["id"], IMPORT_ID);
            assert_ne!(meta["permissions"]["node"]["enabled"], true);
        }

        let rows = rpc(
            "flint_spark_db_query",
            json!({ "sparkId": IMPORT_ID, "sql": "SELECT 42 AS answer" }),
        )
        .await
        .unwrap();
        assert_eq!(
            rows["rows"][0][0],
            json!({ "type": "integer", "value": 42 })
        );
        // The bus reads the installed manifest, not the record returned by get.
        let extra = rpc(
            "flint_spark_bus_authorize",
            json!({ "sparkId": IMPORT_ID, "capability": "items.read" }),
        )
        .await
        .expect_err("surplus approval must not widen the installed manifest");
        assert!(extra.contains("permission"), "{extra}");

        // Read a known, existing fixture outside the installation. A missing
        // file or an unsupported host method is not a permission denial.
        let denied = rpc(
            "flint_spark_worker",
            json!({ "op": "hostCall", "sparkId": IMPORT_ID,
                    "method": "fs.readFile", "params": { "path": probe } }),
        )
        .await
        .expect_err("archived read scope must not authorize a host call");
        assert!(
            denied.contains("not allowed") || denied.contains("permission"),
            "{denied}"
        );
        store.spark_db.close(IMPORT_ID).unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn spark_bundle_import_rejects_invalid_files_before_review() {
        let (dir, store, router, events) = setup_router("import-invalid");
        let rpc =
            |method: &'static str, request| import_test_rpc(&router, &events, method, request);
        let existing = rpc(
            "flint_spark_create",
            json!({ "id": IMPORT_ID, "name": "Existing" }),
        )
        .await
        .unwrap();
        let existing_dir = store.spark_dir(existing["id"].as_str().unwrap()).unwrap();
        let original = fs::read(existing_dir.join("spark.json")).unwrap();
        let sentinel = existing_dir.join("sentinel.txt");
        fs::write(&sentinel, b"keep").unwrap();

        let entry = legacy_archive_file(IMPORT_ENTRY, IMPORT_HTML);
        let mut bad_mode = entry.clone();
        bad_mode["mode"] = json!(0o120644); // not a regular file
        let mut bad_digest = legacy_archive_file("assets/sample.txt", "abc");
        bad_digest["sha256"] = json!("00".repeat(32));
        let mut bad_len = legacy_archive_file("assets/sample.txt", "abc");
        bad_len["bytes"] = json!(2); // same base64 width as 3; check the decoded bytes
        let mut bad_encoding = legacy_archive_file("assets/sample.txt", "x");
        bad_encoding["contentBase64"] = json!("????");
        let mut too_many = vec![entry.clone()];
        for i in 0..flint_spark_runtime::types::MAX_SPARK_FILES {
            too_many.push(legacy_archive_file(&format!("assets/{i}.txt"), "x"));
        }
        let path = dir.join("invalid.spark");
        // Even with an existing install, a well-formed archive can be reviewed.
        // Each error below must come from the file table, not an ID collision.
        let inspect = || rpc("flint_spark_bundle_inspect", json!({ "archivePath": path }));
        fs::write(
            &path,
            serde_json::to_vec(&legacy_archive(vec![entry.clone()])).unwrap(),
        )
        .unwrap();
        inspect().await.unwrap();
        for (case, files) in [
            (
                "missing entry",
                vec![legacy_archive_file("other.html", IMPORT_HTML)],
            ),
            (
                "traversal",
                vec![entry.clone(), legacy_archive_file("../outside.txt", "x")],
            ),
            ("non-file mode", vec![bad_mode]),
            ("false checksum", vec![entry.clone(), bad_digest]),
            ("bad base64", vec![entry.clone(), bad_encoding]),
            ("false length", vec![entry, bad_len]),
            ("excess file count", too_many),
        ] {
            fs::write(&path, serde_json::to_vec(&legacy_archive(files)).unwrap()).unwrap();
            assert!(inspect().await.is_err(), "issued a review for {case}");
            assert_eq!(fs::read(&sentinel).unwrap(), b"keep", "{case}");
            assert_eq!(
                fs::read(existing_dir.join("spark.json")).unwrap(),
                original,
                "{case}"
            );
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn spark_crud_db_snapshots_bundle_bus_agent_and_pip() {
        let (dir, store, router, events) = setup_router("spark");

        let created = router
            .dispatch(
                "flint_spark_create",
                json!({
                    "request": {
                        "name": "Budget Tracker",
                        "description": "Tracks monthly expenses",
                        "source": {
                            "html": "<h1>Budget</h1>",
                            "css": "body { color: white; }",
                            "ui_js": "console.log('hi');",
                            "esm_dependencies": [],
                            "worker_js": "",
                            "npm_dependencies": []
                        },
                        "permissions": { "db": true, "flint.items": true }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(created.error.is_none(), "{:?}", created.error);
        let spark_id = created.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        // Storage get/set
        let _ = router
            .dispatch(
                "flint_spark_storage",
                json!({ "request": { "op": "set", "sparkId": spark_id, "key": "theme", "value": "dark" } }),
                events.clone(),
            )
            .await;
        let got_kv = router
            .dispatch(
                "flint_spark_storage",
                json!({ "request": { "op": "get", "sparkId": spark_id, "key": "theme" } }),
                events.clone(),
            )
            .await;
        assert_eq!(got_kv.result, Some(Value::String("dark".to_string())));

        // Spark DB execute & query
        let _ = router
            .dispatch(
                "flint_spark_db_execute",
                json!({ "request": { "sparkId": spark_id, "sql": "CREATE TABLE items (id INTEGER, title TEXT)" } }),
                events.clone(),
            )
            .await;
        let inserted = router
            .dispatch(
                "flint_spark_db_execute",
                json!({
                    "request": {
                        "sparkId": spark_id,
                        "sql": "INSERT INTO items (id, title) VALUES (?, ?)",
                        "params": [{ "type": "integer", "value": 1 }, { "type": "text", "value": "Coffee" }]
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(inserted.result, Some(json!(1)));

        let queried = router
            .dispatch(
                "flint_spark_db_query",
                json!({ "request": { "sparkId": spark_id, "sql": "SELECT id, title FROM items WHERE id = ?", "params": [{ "type": "integer", "value": 1 }] } }),
                events.clone(),
            )
            .await;
        assert!(queried.error.is_none(), "{:?}", queried.error);
        assert_eq!(
            queried.result.as_ref().unwrap()["rows"][0][1]["value"],
            "Coffee"
        );

        // Flint Bus authorization
        let bus_ok = router
            .dispatch(
                "flint_spark_bus_authorize",
                json!({ "request": { "sparkId": spark_id, "capability": "items.read" } }),
                events.clone(),
            )
            .await;
        assert_eq!(bus_ok.result.as_ref().unwrap()["permission"], "flint.items");

        let bus_denied = router
            .dispatch(
                "flint_spark_bus_authorize",
                json!({ "request": { "sparkId": spark_id, "capability": "schedule.run" } }),
                events.clone(),
            )
            .await;
        assert!(bus_denied.error.is_some());

        // Snapshot capture & list
        let snap = router
            .dispatch(
                "flint_spark_snapshot_capture",
                json!({ "request": { "sparkId": spark_id, "reason": "initial" } }),
                events.clone(),
            )
            .await;
        assert!(snap.error.is_none(), "{:?}", snap.error);
        assert!(snap.result.as_ref().unwrap()["files"]
            .as_array()
            .unwrap()
            .iter()
            .all(|file| !is_spark_database_path(Path::new(file["path"].as_str().unwrap()))));
        let snap_list = router
            .dispatch(
                "flint_spark_snapshot_list",
                json!({ "request": { "sparkId": spark_id } }),
                events.clone(),
            )
            .await;
        assert_eq!(
            snap_list.result.as_ref().unwrap().as_array().unwrap().len(),
            1
        );

        // Bundle export -> inspect -> rejected import over the live installation
        let install = store.spark_dir(&spark_id).unwrap();
        let sentinel = install.join("assets").join("sentinel.txt");
        fs::create_dir_all(install.join("assets")).unwrap();
        fs::write(&sentinel, b"at export").unwrap();
        let bundle_path = dir.join("budget.spark");
        let exported = router
            .dispatch(
                "flint_spark_bundle_export",
                json!({
                    "request": {
                        "sparkId": spark_id,
                        "archivePath": bundle_path.to_string_lossy(),
                        "name": "Budget Tracker",
                        "version": "1.0.0",
                        "entry": "source/index.html",
                        "permissions": ["db"]
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(exported.error.is_none(), "{:?}", exported.error);
        assert!(exported.result.as_ref().unwrap()["strippedPaths"]
            .as_array()
            .unwrap()
            .contains(&json!("spark.db")));
        let inspected = router
            .dispatch(
                "flint_spark_bundle_inspect",
                json!({ "request": { "archivePath": bundle_path.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        assert!(inspected.error.is_none(), "{:?}", inspected.error);
        let review_id = inspected.result.as_ref().unwrap()["reviewId"]
            .as_str()
            .unwrap()
            .to_string();
        let original = fs::read(install.join("spark.json")).unwrap();
        fs::write(&sentinel, b"updated since export").unwrap();
        let imported = router
            .dispatch(
                "flint_spark_bundle_import",
                json!({ "request": { "reviewId": review_id, "approved": ["db"] } }),
                events.clone(),
            )
            .await;
        let collision = imported
            .error
            .expect("import over an existing Spark succeeded");
        assert!(
            collision.message.contains("already installed"),
            "{collision:?}"
        );
        assert_eq!(fs::read(install.join("spark.json")).unwrap(), original);
        assert_eq!(fs::read(&sentinel).unwrap(), b"updated since export");

        // DB permission does not grant Agent access. The granted lifecycle has
        // its own test with a real HTTP exchange and terminal readback.
        let ensured = router
            .dispatch(
                "flint_spark_agent_ensure_session",
                json!({ "request": { "appId": spark_id, "appDataWorkspace": "default" } }),
                events.clone(),
            )
            .await;
        assert!(ensured
            .error
            .unwrap()
            .message
            .contains("Agent access is not enabled"));

        let run = router
            .dispatch(
                "flint_spark_agent_run",
                json!({ "request": { "appId": spark_id, "prompt": "Summarize expenses" } }),
                events.clone(),
            )
            .await;
        assert!(run
            .error
            .unwrap()
            .message
            .contains("Agent access is not enabled"));

        let stale = router
            .dispatch(
                "flint_spark_agent_cancel_stale_runs",
                json!({ "request": { "appId": spark_id } }),
                events.clone(),
            )
            .await;
        assert!(stale
            .error
            .unwrap()
            .message
            .contains("Agent access is not enabled"));

        let rendered = router
            .dispatch(
                "flint_spark_render_slide_page",
                json!({ "request": { "html": "<div>Slide 1</div>", "format": "svg" } }),
                events,
            )
            .await;
        assert!(rendered
            .result
            .as_ref()
            .unwrap()
            .as_str()
            .unwrap()
            .starts_with("data:image/svg+xml;base64,"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn desktop_cards_computer_use_fingerprint_browser_and_peer_host() {
        let (dir, store, router, events) = setup_router("cards-fp-peer");

        // Seed a checklist card and exercise Desktop Card commands
        {
            let mut cards = store.desktop_cards.lock().await;
            cards.cards.push(DesktopCardRecord {
                id: "card-1".to_string(),
                title: "Daily Checklist".to_string(),
                subtitle: None,
                icon: None,
                accent: Some("accent".to_string()),
                template: json!({
                    "kind": "checklist",
                    "items": [{ "id": "i1", "text": "Ship daemon", "done": false }]
                }),
                data: None,
                data_source: None,
                link: None,
                size: None,
                position: None,
                visible: true,
                always_on_top: false,
                desktop_pinned: Some(false),
                desktop_pin_failure: None,
                desktop_pinning_supported: None,
                origin: None,
                created_at_ms: now_ms(),
                updated_at_ms: now_ms(),
                last_data: None,
            });
            save_json_struct(&store.desktop_cards_path(), &*cards).unwrap();
        }

        let toggled = router
            .dispatch(
                "desktop_card_set_checklist_item",
                json!({ "request": { "cardId": "card-1", "itemId": "i1", "done": true } }),
                events.clone(),
            )
            .await;
        assert_eq!(
            toggled.result.as_ref().unwrap()["template"]["items"][0]["done"],
            true
        );

        let pinned = router
            .dispatch(
                "desktop_card_set_always_on_top",
                json!({ "request": { "cardId": "card-1", "alwaysOnTop": true } }),
                events.clone(),
            )
            .await;
        assert_eq!(pinned.result.as_ref().unwrap()["alwaysOnTop"], true);
        assert_eq!(pinned.result.as_ref().unwrap()["desktopPinned"], false);

        // Computer Use & Slipwing
        let sw_mode = router
            .dispatch(
                "slipwing_set_default_mode",
                json!({ "request": { "mode": "watch" } }),
                events.clone(),
            )
            .await;
        assert_eq!(sw_mode.result.as_ref().unwrap()["defaultMode"], "watch");

        let cu_status = router
            .dispatch("computer_use_get_status", json!({}), events.clone())
            .await;
        assert_eq!(
            cu_status.result.as_ref().unwrap()["slipwing"]["defaultMode"],
            "watch"
        );

        // Fingerprint Browser
        let fp_profile = router
            .dispatch(
                "fingerprint_browser_upsert_profile",
                json!({ "request": { "name": "Research Profile", "seed": 424242 } }),
                events.clone(),
            )
            .await;
        let prof_id = fp_profile.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        let fp_default = router
            .dispatch(
                "fingerprint_browser_set_default_profile",
                json!({ "request": { "profileId": prof_id } }),
                events.clone(),
            )
            .await;
        assert_eq!(
            fp_default.result.as_ref().unwrap()["defaultProfileId"],
            prof_id
        );

        // Peer Host
        let _ = router
            .dispatch(
                "peer_host_bridge_ready",
                json!({ "request": { "ready": true } }),
                events.clone(),
            )
            .await;
        let _ = router
            .dispatch(
                "peer_control_attach",
                json!({ "controllerDeviceId": "ctrl-1" }),
                events.clone(),
            )
            .await;
        let ping = router
            .dispatch("peer_mode_ping", json!({}), events.clone())
            .await;
        assert_eq!(ping.result.as_ref().unwrap()["ok"], true);
        assert_eq!(ping.result.as_ref().unwrap()["host_ui_ready"], true);

        let _ = router
            .dispatch(
                "peer_controller_set_active",
                json!({ "active": true }),
                events,
            )
            .await;
        assert!(store.peer_controller_active.load(Ordering::SeqCst));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn fingerprint_reaping_transfer_eviction_dispatch_peer_account_and_ssh_discovery_work() {
        let (dir, store, router, events) = setup_router("reap-evict-more");

        // 1. Fingerprint browser reaping: insert an already-exited child and verify get_status reaps it
        let mut child = if cfg!(windows) {
            let mut c = std::process::Command::new("cmd");
            c.args(["/c", "exit", "0"]);
            c.spawn().unwrap()
        } else {
            let mut c = std::process::Command::new("sh");
            c.args(["-c", "exit 0"]);
            c.spawn().unwrap()
        };
        let _ = child.wait();
        {
            let pid_name =
                openbitfun_core::service::fingerprint_browser::DEFAULT_FINGERPRINT_PROFILE_ID
                    .to_string();
            store.fp_runtime.insert_running_child_for_test(
                pid_name.clone(),
                openbitfun_core::service::fingerprint_browser::RunningBrowserInstance {
                    profile_id: pid_name,
                    profile_name: "Agent 默认环境".to_string(),
                    pid: 999_999,
                    mode: LaunchMode::Cdp,
                    headed: false,
                    cdp_port: Some(9222),
                    cdp_url: Some("http://127.0.0.1:9222".to_string()),
                    ws_endpoint: Some("ws://127.0.0.1:9222/devtools/browser".to_string()),
                    engine: None,
                    bidi_url: None,
                    protocol: None,
                    user_data_dir: dir.to_string_lossy().into_owned(),
                    started_at: now_rfc3339(),
                },
                child,
            );
        }
        let fp_status = router
            .dispatch("fingerprint_browser_get_status", json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert!(
            fp_status["runningInstances"].as_array().unwrap().is_empty(),
            "exited child must be reaped from running_instances"
        );

        // Without an installed kernel, open_preview_target fails cleanly and close_preview_target returns false.
        let preview_err = router
            .dispatch(
                "fingerprint_browser_open_preview_target",
                json!({ "request": { "url": "https://example.com" } }),
                events.clone(),
            )
            .await;
        assert!(
            preview_err.error.is_some(),
            "open_preview_target must fail when no kernel is installed"
        );
        assert_eq!(
            router
                .dispatch(
                    "fingerprint_browser_close_preview_target",
                    json!({ "request": { "profileId": "agent-default", "targetId": "t-none" } }),
                    events.clone(),
                )
                .await
                .result
                .unwrap(),
            Value::Bool(false)
        );

        // 2. cancel_transfer uses FIFO eviction (does NOT wipe active entries at 256!)
        for i in 0..260 {
            assert!(router
                .dispatch(
                    "cancel_transfer",
                    json!({ "request": { "transferId": format!("tx-{i}") } }),
                    events.clone(),
                )
                .await
                .error
                .is_none());
        }
        {
            let transfers = store.transfers.lock().unwrap();
            let cancelled = &transfers.early;
            assert_eq!(cancelled.len(), MAX_CANCELLED_TRANSFERS);
            assert!(
                !cancelled.contains("tx-0"),
                "oldest entry should be evicted"
            );
            assert!(
                cancelled.contains("tx-259"),
                "newest entry must NOT be wiped by abrupt clear()"
            );
            assert!(cancelled.contains("tx-4"));
        }

        // 3. Dispatch probe_target, status, append, answer, continue, sync_result
        let probed = router
            .dispatch(
                "dispatch_probe_target",
                json!({ "request": { "target": { "kind": "local" } } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(probed["cliInstalled"], true);

        let ws_dir = dir.join("dispatch_ws");
        fs::create_dir_all(&ws_dir).unwrap();
        let _ = router
            .dispatch(
                "dispatch_submit",
                json!({
                    "request": {
                        "jobId": "job-test-2",
                        "target": { "kind": "local" },
                        "sessionId": "ds-2",
                        "sourceWorkspacePath": ws_dir.to_string_lossy(),
                        "prompt": "Run checks",
                        "agentType": "Standard",
                        "approvalPolicy": "ask"
                    }
                }),
                events.clone(),
            )
            .await;

        let status = router
            .dispatch(
                "dispatch_status",
                json!({ "request": { "jobId": "job-test-2", "cursor": 0 } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(status["state"], "queued");

        let appended = router
            .dispatch(
                "dispatch_append",
                json!({ "request": { "jobId": "job-test-2", "content": "note" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(appended["accepted"], true);

        let answered = router
            .dispatch(
                "dispatch_answer",
                json!({
                    "request": {
                        "jobId": "job-test-2",
                        "requestId": "perm-1",
                        "reply": "allow"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(answered.error.is_none());

        let cont = router
            .dispatch(
                "dispatch_continue",
                json!({
                    "request": {
                        "jobId": "job-test-2",
                        "turnId": "turn-2",
                        "prompt": "next step"
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(cont["accepted"], true);

        let synced = router
            .dispatch(
                "dispatch_sync_result",
                json!({ "request": { "jobId": "job-test-2" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(synced["branch"], "dispatch/job-test-2");

        // 4. Account session subscription roundtrip
        let sub = router
            .dispatch(
                "account_subscribe_session",
                json!({ "request": { "targetDeviceId": "dev-1", "sessionId": "s-acct" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let sub_id = sub.as_str().unwrap().to_string();
        assert!(router
            .dispatch(
                "account_load_older_session",
                json!({ "request": { "subscriptionId": sub_id } }),
                events.clone(),
            )
            .await
            .error
            .is_none());
        assert!(router
            .dispatch(
                "account_unsubscribe_session",
                json!({ "request": { "subscriptionId": sub_id } }),
                events.clone(),
            )
            .await
            .error
            .is_none());

        // 5. Peer host pending invoke completion & stale/expired pruning
        let (tx_live, rx_live) = oneshot::channel();
        let (tx_stale, _rx_stale) = oneshot::channel();
        store
            .insert_peer_pending_invoke_for_test(
                "inv-stale".to_string(),
                Instant::now() - Duration::from_secs(PEER_PENDING_INVOKE_TTL_SECS + 10),
                tx_stale,
            )
            .await;
        store
            .insert_peer_pending_invoke_for_test("inv-live".to_string(), Instant::now(), tx_live)
            .await;
        let stale_res = router
            .dispatch(
                "peer_host_invoke_complete",
                json!({ "request": { "id": "inv-stale", "ok": true } }),
                events.clone(),
            )
            .await;
        assert!(stale_res.error.is_some(), "expired invoke should be pruned");

        let live_res = router
            .dispatch(
                "peer_host_invoke_complete",
                json!({ "request": { "id": "inv-live", "ok": true, "value": 42 } }),
                events.clone(),
            )
            .await;
        assert!(live_res.error.is_none());
        let received = rx_live.await.unwrap();
        assert!(received.ok);
        assert_eq!(received.value, Some(json!(42)));

        // 6. Desktop cards list/get/set_visible/delete
        {
            let mut cards = store.desktop_cards.lock().await;
            cards.cards.push(DesktopCardRecord {
                id: "card-2".to_string(),
                title: "Card Two".to_string(),
                subtitle: None,
                icon: None,
                accent: None,
                template: json!({ "kind": "note" }),
                data: None,
                data_source: None,
                link: None,
                size: None,
                position: None,
                visible: true,
                always_on_top: false,
                desktop_pinned: None,
                desktop_pin_failure: None,
                desktop_pinning_supported: None,
                origin: None,
                created_at_ms: now_ms(),
                updated_at_ms: now_ms(),
                last_data: None,
            });
            save_json_struct(&store.desktop_cards_path(), &*cards).unwrap();
        }
        let cards_list = router
            .dispatch("desktop_card_list", json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert_eq!(cards_list["cards"].as_array().unwrap().len(), 1);
        assert!(router
            .dispatch(
                "desktop_card_set_visible",
                json!({ "request": { "cardId": "card-2", "visible": false } }),
                events.clone(),
            )
            .await
            .error
            .is_none());
        assert!(router
            .dispatch(
                "desktop_card_delete",
                json!({ "request": { "cardId": "card-2" } }),
                events.clone(),
            )
            .await
            .error
            .is_none());

        // 7. SSH discovery commands: ssh_list_wsl_distributions & ssh_list_docker_containers
        let wsl_res = router
            .dispatch("ssh_list_wsl_distributions", json!({}), events.clone())
            .await;
        assert!(wsl_res.error.is_none());
        assert!(wsl_res.result.unwrap()["distributions"].is_array());

        let docker_res = router
            .dispatch(
                "ssh_list_docker_containers",
                json!({ "request": { "host": "local", "container": { "local": true, "dockerPath": "nonexistent-docker-bin-flint-test" } } }),
                events,
            )
            .await;
        // Either returns Ok([]) or a clean command error without panicking
        assert!(
            docker_res.error.is_some() || docker_res.result.as_ref().is_some_and(Value::is_array)
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn spark_ai_real_sse_streaming_chat_and_complete_with_loopback_server() {
        use axum::http::header::CONTENT_TYPE;
        use axum::routing::post;
        use axum::Router;

        let (dir, store, router, events) = setup_router("spark-ai-sse");

        // Spin up a real loopback HTTP SSE server supporting both OpenAI Chat and Anthropic Messages.
        let app = Router::new()
            .route(
                "/v1/chat/completions",
                post(|| async {
                    let body = concat!(
                        "data: {\"id\":\"cmpl-1\",\"choices\":[{\"delta\":{\"content\":\"Hello \"}}]}\n\n",
                        "data: {\"id\":\"cmpl-1\",\"choices\":[{\"delta\":{\"content\":\"Spark\"}}]}\n\n",
                        "data: {\"id\":\"cmpl-1\",\"choices\":[{\"delta\":{\"content\":\"!\",\"reasoning_content\":\"think\"}}]}\n\n",
                        "data: {\"id\":\"cmpl-1\",\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":4,\"total_tokens\":14}}\n\n",
                        "data: [DONE]\n\n"
                    );
                    ([(CONTENT_TYPE, "text/event-stream")], body)
                }),
            )
            .route(
                "/v1/messages",
                post(|| async {
                    let body = concat!(
                        "event: message_start\n",
                        "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":7}}}\n\n",
                        "event: content_block_delta\n",
                        "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Claude \"}}\n\n",
                        "event: content_block_delta\n",
                        "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"OK\"}}\n\n",
                        "event: message_delta\n",
                        "data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":3}}\n\n",
                        "event: message_stop\n",
                        "data: {\"type\":\"message_stop\"}\n\n"
                    );
                    ([(CONTENT_TYPE, "text/event-stream")], body)
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback mock sse server");
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        // Seed OpenAI-compatible and Anthropic models into ConfigStore.
        let openai_base = format!("http://{addr}/v1");
        let anthropic_base = format!("http://{addr}");
        store
            .config_store
            .set_path(
                "ai.models",
                json!([
                    {
                        "id": "m-openai",
                        "name": "Local OpenAI",
                        "model_name": "gpt-mock",
                        "provider": "openai",
                        "base_url": openai_base,
                        "api_key": "sk-mock-openai",
                        "enabled": true
                    },
                    {
                        "id": "m-anthropic",
                        "name": "Local Claude",
                        "model_name": "claude-mock",
                        "provider": "anthropic",
                        "base_url": anthropic_base,
                        "api_key": "sk-mock-anthropic",
                        "enabled": true
                    }
                ]),
                &events,
            )
            .await
            .unwrap();
        store
            .config_store
            .set_path("ai.default_models.primary", json!("m-openai"), &events)
            .await
            .unwrap();

        // Create a Spark with AI permission enabled.
        let created = router
            .dispatch(
                "flint_spark_create",
                json!({
                    "request": {
                        "name": "AI Spark",
                        "description": "Tests real SSE streaming",
                        "source": { "html": "<div>AI</div>", "css": "", "ui_js": "", "worker_js": "" },
                        "permissions": { "ai": { "enabled": true } }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(created.error.is_none(), "{:?}", created.error);
        let spark_id = created.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        // 1. listModels reflects configured models + default flag
        let models_res = router
            .dispatch(
                "flint_spark_ai",
                json!({ "request": { "op": "listModels", "sparkId": spark_id } }),
                events.clone(),
            )
            .await;
        assert!(models_res.error.is_none(), "{:?}", models_res.error);
        let models = models_res.result.as_ref().unwrap().as_array().unwrap();
        assert_eq!(models.len(), 2);
        assert!(models
            .iter()
            .any(|m| m["id"] == "m-openai" && m["isDefault"] == true));

        // 2. complete (OpenAI-compatible SSE -> assembled text + usage)
        let complete_res = router
            .dispatch(
                "flint_spark_ai",
                json!({
                    "request": {
                        "op": "complete",
                        "sparkId": spark_id,
                        "prompt": "Say hello"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(complete_res.error.is_none(), "{:?}", complete_res.error);
        let complete_val = complete_res.result.unwrap();
        assert_eq!(complete_val["text"], "Hello Spark!");
        assert_eq!(complete_val["usage"]["promptTokens"], 10);
        assert_eq!(complete_val["usage"]["completionTokens"], 4);
        assert_eq!(complete_val["usage"]["totalTokens"], 14);

        // 3. complete (Anthropic SSE -> assembled text + usage)
        let anth_res = router
            .dispatch(
                "flint_spark_ai",
                json!({
                    "request": {
                        "op": "complete",
                        "sparkId": spark_id,
                        "prompt": "Ping",
                        "model": "m-anthropic"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(anth_res.error.is_none(), "{:?}", anth_res.error);
        let anth_val = anth_res.result.unwrap();
        assert_eq!(anth_val["text"], "Claude OK");
        assert_eq!(anth_val["usage"]["promptTokens"], 7);
        assert_eq!(anth_val["usage"]["completionTokens"], 3);
        assert_eq!(anth_val["usage"]["totalTokens"], 10);

        // 4. chat streaming emits real `spark://ai-stream` delta chunks + done event
        let mut rx = events.subscribe();
        let chat_res = router
            .dispatch(
                "flint_spark_ai",
                json!({
                    "request": {
                        "op": "chat",
                        "sparkId": spark_id,
                        "streamId": "stream-sse-1",
                        "messages": [{ "role": "user", "content": "Stream hello" }]
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(chat_res.error.is_none(), "{:?}", chat_res.error);
        assert_eq!(chat_res.result.unwrap()["streamId"], "stream-sse-1");

        let mut chunks = Vec::new();
        let mut done_payload: Option<Value> = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            match tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
                Ok(Ok(env)) if env.event == SPARK_AI_STREAM_EVENT => {
                    if env.payload["streamId"] != "stream-sse-1" {
                        continue;
                    }
                    match env.payload["type"].as_str() {
                        Some("chunk") => chunks.push(env.payload.clone()),
                        Some("done") => {
                            done_payload = Some(env.payload.clone());
                            break;
                        }
                        Some("error") => {
                            panic!("unexpected spark://ai-stream error: {}", env.payload);
                        }
                        _ => {}
                    }
                }
                Ok(Ok(_)) => continue,
                _ => break,
            }
        }
        assert!(
            chunks.len() >= 3,
            "expected >=3 delta chunks on spark://ai-stream, got {chunks:?}"
        );
        let joined_deltas: String = chunks
            .iter()
            .filter_map(|c| c["data"]["text"].as_str())
            .collect();
        assert_eq!(joined_deltas, "Hello Spark!");
        let done = done_payload.expect("expected terminal done frame on spark://ai-stream");
        assert_eq!(done["appId"], spark_id);
        assert_eq!(done["data"]["fullText"], "Hello Spark!");
        assert_eq!(done["data"]["usage"]["totalTokens"], 14);

        server_task.abort();
        store.shutdown().await;
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn legacy_spark_calls_cannot_promote_read_scopes_or_select_a_different_fs_handler() {
        let (dir, _store, router, events) = setup_router("host-policy");
        let created = router
            .dispatch(
                "flint_spark_create",
                json!({
                    "request": { "name":"Fixture policy", "source":{"html":"<p>fixture</p>"},
                        "permissions":{"node":{"enabled":false},"fs":{"read":[dir]}} }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let id = created["id"].as_str().unwrap();
        let target = dir.join("read-only");
        for (rpc, op) in [
            ("flint_spark_worker", "hostCall"),
            ("flint_spark_worker", "call"),
            ("flint_spark_worker_call", "call"),
        ] {
            let res = router
                .dispatch(
                    rpc,
                    json!({"request":{"op":op,"sparkId":id,"method":"fs.writeFile",
                "params":{"path":target,"data":"denied"}}}),
                    events.clone(),
                )
                .await;
            assert!(res.error.unwrap().message.contains("not allowed"));
            assert!(!target.exists());
        }
        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn spark_worker_pool_real_execution_and_lifecycle_events() {
        let (dir, store, router, events) = setup_router("spark-worker-pool");
        store.start_with_events(events.clone());

        let created = router
            .dispatch(
                "flint_spark_create",
                json!({
                    "request": {
                        "name": "Worker Math Spark",
                        "description": "Exercises real Node/Bun worker pool",
                        "source": {
                            "html": "<div>Worker</div>",
                            "css": "",
                            "ui_js": "",
                            "worker_js": "module.exports = { add: ({ a, b }) => ({ sum: a + b }), notify: () => { global.rpcEmit('tick', { n: 7 }); return { ok: true }; } };"
                        },
                        "permissions": {
                            "node": { "enabled": true, "timeout_ms": 10000 }
                        }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(created.error.is_none(), "{:?}", created.error);
        let spark_id = created.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        // Host primitive `os.info` always executes without requiring Node/Bun.
        let host_os = router
            .dispatch(
                "flint_spark_worker",
                json!({
                    "request": {
                        "op": "hostCall",
                        "sparkId": spark_id,
                        "method": "os.info",
                        "params": {}
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(host_os.error.is_none(), "{:?}", host_os.error);
        assert!(host_os.result.as_ref().unwrap()["platform"].is_string());

        // Subscribe before lifecycle & worker execution calls.
        let mut rx = events.subscribe();

        // Explicit restart & stop must emit `spark-worker-restarted` and `spark-worker-stopped`.
        let restarted = router
            .dispatch(
                "flint_spark_worker",
                json!({ "request": { "op": "restart", "sparkId": spark_id } }),
                events.clone(),
            )
            .await;
        assert!(restarted.error.is_none(), "{:?}", restarted.error);
        assert_eq!(restarted.result.as_ref().unwrap()["id"], spark_id);

        let stopped = router
            .dispatch(
                "flint_spark_worker",
                json!({ "request": { "op": "stop", "sparkId": spark_id } }),
                events.clone(),
            )
            .await;
        assert!(stopped.error.is_none(), "{:?}", stopped.error);

        let mut saw_restarted = false;
        let mut saw_stopped = false;
        while let Ok(env) = rx.try_recv() {
            if env.event == SPARK_WORKER_RESTARTED_EVENT && env.payload["id"] == spark_id {
                saw_restarted = true;
            }
            if env.event == SPARK_WORKER_STOPPED_EVENT && env.payload["id"] == spark_id {
                saw_stopped = true;
            }
        }
        assert!(saw_restarted, "expected spark-worker-restarted event");
        assert!(saw_stopped, "expected spark-worker-stopped event");

        // When Node or Bun is installed in the test environment, run real JSON-RPC calls!
        if flint_spark_runtime::detect_runtime().is_some() {
            let sum_res = router
                .dispatch(
                    "flint_spark_worker",
                    json!({
                        "request": {
                            "op": "call",
                            "sparkId": spark_id,
                            "method": "add",
                            "params": { "a": 19, "b": 23 }
                        }
                    }),
                    events.clone(),
                )
                .await;
            assert!(sum_res.error.is_none(), "{:?}", sum_res.error);
            assert_eq!(sum_res.result.as_ref().unwrap()["sum"], 42);

            let notify_res = router
                .dispatch(
                    "flint_spark_worker_call",
                    json!({
                        "request": {
                            "sparkId": spark_id,
                            "method": "notify",
                            "params": {}
                        }
                    }),
                    events.clone(),
                )
                .await;
            assert!(notify_res.error.is_none(), "{:?}", notify_res.error);
            assert_eq!(notify_res.result.as_ref().unwrap()["ok"], true);

            let running = router
                .dispatch(
                    "flint_spark_worker",
                    json!({ "request": { "op": "listRunning" } }),
                    events.clone(),
                )
                .await;
            assert!(running
                .result
                .as_ref()
                .unwrap()
                .as_array()
                .unwrap()
                .iter()
                .any(|id| id == &spark_id));

            // Shutdown must terminate the running worker and emit `spark-worker-stopped`.
            store.shutdown().await;
            let running_after = router
                .dispatch(
                    "flint_spark_worker",
                    json!({ "request": { "op": "listRunning" } }),
                    events.clone(),
                )
                .await;
            assert!(running_after
                .result
                .as_ref()
                .unwrap()
                .as_array()
                .unwrap()
                .is_empty());

            let worker_push_event = format!("spark://worker-event:{spark_id}");
            let mut saw_push = false;
            let mut saw_shutdown_stop = false;
            while let Ok(env) = rx.try_recv() {
                if env.event == worker_push_event && env.payload["event"] == "tick" {
                    assert_eq!(env.payload["data"]["n"], 7);
                    saw_push = true;
                }
                if env.event == SPARK_WORKER_STOPPED_EVENT
                    && env.payload["id"] == spark_id
                    && env.payload["reason"] == "daemon-shutdown"
                {
                    saw_shutdown_stop = true;
                }
            }
            assert!(
                saw_push,
                "expected worker push event on {worker_push_event}"
            );
            assert!(
                saw_shutdown_stop,
                "expected spark-worker-stopped on daemon shutdown"
            );
        } else {
            store.shutdown().await;
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn relay_bridge_events_and_state_transitions() {
        use crate::relay_bridge::{
            ACCOUNT_DEVICE_PRESENCE_EVENT, ACCOUNT_SESSION_SYNC_ERROR_EVENT,
            ACCOUNT_SETTINGS_APPLIED_EVENT, PEER_EVENT_SOURCE_KEY, RELAY_SESSION_GAP_EVENT,
            SESSION_INTERACTION_CHANGED_EVENT, SESSION_RECORD_EVENT,
        };
        use openbitfun_core::service::remote_connect::relay_client::DevicePresenceEntry;

        let (dir, store, _router, events) = setup_router("relay-bridge");
        store.start_with_events(events.clone());
        let mut rx = events.subscribe();

        let bridge = store.relay_bridge();

        // 1. Presence update -> `account://device-presence`
        bridge
            .update_presence(vec![DevicePresenceEntry {
                device_id: "peer-mac".to_string(),
                device_name: "Studio Mac".to_string(),
                device_alias: Some("Studio".to_string()),
                device_os: Some("macos".to_string()),
                ..Default::default()
            }])
            .await;
        assert_eq!(bridge.snapshot().await.online_count, 1);

        // 2. Session record -> `session-record`
        bridge.emit_session_record(
            "peer-mac",
            Some("sub-1"),
            json!({ "sessionId": "s-relay-1", "id": "rec-1", "kind": "text" }),
        );

        // 3. Session gap -> `relay://session-gap`
        bridge.emit_session_gap("peer-mac", "s-relay-1", "evicted", true);

        // 4. Interaction change -> `session-interaction-changed`
        bridge.emit_session_interaction_changed("peer-mac", "s-relay-1", 4);

        // 5. Sync error -> `account://session-sync-error`
        bridge.emit_session_sync_error(
            "peer-mac",
            "s-relay-1",
            Some("sub-1"),
            "temporary relay timeout",
            true,
        );

        // 6. Incoming synced settings -> updates ConfigStore & emits `account://settings-applied`
        bridge
            .handle_incoming_device_event(
                "peer-mac",
                ACCOUNT_SETTINGS_APPLIED_EVENT,
                json!({ "patch": { "app.language": "zh-CN" } }),
            )
            .await;

        let lang = store
            .config_store
            .get_path(Some("app.language"))
            .await
            .unwrap();
        assert_eq!(lang, json!("zh-CN"));

        let mut seen = HashMap::<String, Value>::new();
        while let Ok(env) = rx.try_recv() {
            seen.insert(env.event, env.payload);
        }

        let presence = seen
            .get(ACCOUNT_DEVICE_PRESENCE_EVENT)
            .expect("missing account://device-presence");
        // Attaching an event bus alone never authenticates a controllable host.
        assert_eq!(presence["controllerOnly"], true);
        assert_eq!(presence["devices"][0]["device_id"], "peer-mac");

        let rec = seen
            .get(SESSION_RECORD_EVENT)
            .expect("missing session-record");
        assert_eq!(rec["sessionId"], "s-relay-1");
        assert_eq!(rec["subscriptionId"], "sub-1");
        assert_eq!(rec[PEER_EVENT_SOURCE_KEY], "peer-mac");

        let gap = seen
            .get(RELAY_SESSION_GAP_EVENT)
            .expect("missing relay://session-gap");
        assert_eq!(gap["sessionId"], "s-relay-1");
        assert_eq!(gap["reason"], "evicted");
        assert_eq!(gap["resync"], true);
        assert_eq!(gap[PEER_EVENT_SOURCE_KEY], "peer-mac");

        let inter = seen
            .get(SESSION_INTERACTION_CHANGED_EVENT)
            .expect("missing session-interaction-changed");
        assert_eq!(inter["sessionId"], "s-relay-1");
        assert_eq!(inter["userQuestionsRevision"], 4);
        assert_eq!(inter[PEER_EVENT_SOURCE_KEY], "peer-mac");

        let sync_err = seen
            .get(ACCOUNT_SESSION_SYNC_ERROR_EVENT)
            .expect("missing account://session-sync-error");
        assert_eq!(sync_err["targetDeviceId"], "peer-mac");
        assert_eq!(sync_err["sessionId"], "s-relay-1");
        assert_eq!(sync_err["subscriptionId"], "sub-1");
        assert_eq!(sync_err["retrying"], true);

        let settings = seen
            .get(ACCOUNT_SETTINGS_APPLIED_EVENT)
            .expect("missing account://settings-applied");
        assert_eq!(settings["applied"], true);
        assert_eq!(settings[PEER_EVENT_SOURCE_KEY], "peer-mac");

        // Shutdown clears presence & active state cleanly.
        store.shutdown().await;
        let snap = bridge.snapshot().await;
        assert!(!snap.connected);
        assert_eq!(snap.online_count, 0);
        assert_eq!(snap.active_subscriptions, 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn dispatch_probe_and_sync_model_config_real_paths() {
        let (dir, store, router, events) = setup_router("dispatch-real");

        // 1. Device RPC codec roundtrip
        let encoded = encode_device_dispatch_command("dispatch_target_probe", json!({})).unwrap();
        let encoded_val: Value = serde_json::from_str(&encoded).unwrap();
        assert_eq!(encoded_val["cmd"], "host_invoke");
        assert_eq!(encoded_val["command"], "dispatch_target_probe");
        let decoded = decode_device_dispatch_response(
            r#"{"resp":"host_invoke_result","ok":true,"value":{"os":"linux","arch":"x86_64","protocolVersion":4}}"#,
        )
        .unwrap();
        assert_eq!(decoded["arch"], "x86_64");
        assert!(decode_device_dispatch_response(
            r#"{"resp":"host_invoke_result","ok":false,"error":"busy"}"#
        )
        .is_err());

        // 2. Connect a local SSH transport whose remote home points to an isolated temp dir
        let remote_home = dir.join("remote_home");
        fs::create_dir_all(&remote_home).unwrap();
        let connected = router
            .dispatch(
                "ssh_connect",
                json!({
                    "config": {
                        "id": "ssh-real-1",
                        "name": "Real Probe Host",
                        "host": "local",
                        "port": 22,
                        "username": "dev",
                        "auth": { "type": "None" }
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(connected.result.as_ref().unwrap()["success"], true);
        {
            let mut active = store.ssh_active.lock().await;
            active.get_mut("ssh-real-1").unwrap().server_info.home_dir =
                remote_home.to_string_lossy().into_owned();
        }

        // 3. Probe nonexistent workspace -> exists=false, real arch (not "unknown")
        let missing_ws = dir.join("does_not_exist");
        let probe_missing = router
            .dispatch(
                "dispatch_probe_target",
                json!({
                    "request": {
                        "target": {
                            "kind": "ssh",
                            "connectionId": "ssh-real-1",
                            "workspacePath": missing_ws.to_string_lossy()
                        }
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(probe_missing["arch"], std::env::consts::ARCH);
        assert_eq!(probe_missing["protocol"]["workspace"]["exists"], false);
        assert_eq!(probe_missing["protocol"]["workspace"]["isDirectory"], false);
        assert_eq!(
            probe_missing["protocol"]["workspace"]["isGitRepository"],
            false
        );

        // 4. Probe a real git workspace -> exists=true, isGitRepository=true
        let git_ws = dir.join("real_git_ws");
        fs::create_dir_all(&git_ws).unwrap();
        let git_init = process_manager::create_command("git")
            .args(["init", &git_ws.to_string_lossy()])
            .output();
        if git_init.is_ok_and(|o| o.status.success()) {
            let probe_git = router
                .dispatch(
                    "dispatch_probe_target",
                    json!({
                        "request": {
                            "target": {
                                "kind": "ssh",
                                "connectionId": "ssh-real-1",
                                "workspacePath": git_ws.to_string_lossy()
                            }
                        }
                    }),
                    events.clone(),
                )
                .await
                .result
                .unwrap();
            assert_eq!(probe_git["protocol"]["workspace"]["exists"], true);
            assert_eq!(probe_git["protocol"]["workspace"]["isDirectory"], true);
            assert_eq!(probe_git["protocol"]["workspace"]["isGitRepository"], true);
        }

        // 5. Remote device probe when relay is unauthenticated returns honest unreachable diagnostic
        let dev_probe = router
            .dispatch(
                "dispatch_probe_target",
                json!({
                    "request": {
                        "target": {
                            "kind": "device",
                            "deviceId": "dev-remote-peer",
                            "workspacePath": "/tmp/ws"
                        }
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(dev_probe["cliInstalled"], false);
        assert!(dev_probe["protocolError"]
            .as_str()
            .unwrap_or("")
            .contains("not authenticated"));

        // 6. dispatch_sync_model_config fails when no enabled models exist
        let sync_empty = router
            .dispatch(
                "dispatch_sync_model_config",
                json!({ "request": { "connectionId": "ssh-real-1" } }),
                events.clone(),
            )
            .await;
        assert!(sync_empty.error.is_some());

        // 7. Seed controller models (with OAuth token to strip) & existing target app.json
        store
            .config_store
            .set_path(
                "ai.models",
                json!([{
                    "id": "m-primary",
                    "name": "Primary Model",
                    "model_name": "gpt-test",
                    "provider": "openai",
                    "api_key": "sk-test-sync",
                    "enabled": true,
                    "auth": {
                        "type": "subscription",
                        "access_token": "secret-oauth-must-not-sync"
                    }
                }]),
                &events,
            )
            .await
            .unwrap();
        store
            .config_store
            .set_path(
                "ai.default_models",
                json!({ "primary": "m-primary" }),
                &events,
            )
            .await
            .unwrap();

        let target_cfg_dir = remote_home.join(".config").join("flint").join("config");
        fs::create_dir_all(&target_cfg_dir).unwrap();
        let target_cfg_path = target_cfg_dir.join("app.json");
        fs::write(
            &target_cfg_path,
            r#"{"editor":{"font_size":13},"ai":{"models":[],"max_rounds":9}}"#,
        )
        .unwrap();

        let sync_ok = router
            .dispatch(
                "dispatch_sync_model_config",
                json!({ "request": { "connectionId": "ssh-real-1" } }),
                events.clone(),
            )
            .await;
        assert!(sync_ok.error.is_none(), "{:?}", sync_ok.error);

        let synced: Value =
            serde_json::from_str(&fs::read_to_string(&target_cfg_path).unwrap()).unwrap();
        assert_eq!(synced["editor"]["font_size"], 13);
        assert_eq!(synced["ai"]["max_rounds"], 9);
        assert_eq!(synced["ai"]["models"][0]["id"], "m-primary");
        assert_eq!(synced["ai"]["models"][0]["api_key"], "sk-test-sync");
        assert!(synced["ai"]["models"][0]["auth"]
            .get("access_token")
            .is_none());
        assert_eq!(synced["ai"]["default_models"]["primary"], "m-primary");

        // 8. Corrupt existing target app.json refuses to overwrite
        fs::write(&target_cfg_path, "{ not valid json").unwrap();
        let sync_corrupt = router
            .dispatch(
                "dispatch_sync_model_config",
                json!({ "request": { "connectionId": "ssh-real-1" } }),
                events,
            )
            .await;
        assert!(sync_corrupt.error.is_some());
        assert_eq!(
            fs::read_to_string(&target_cfg_path).unwrap(),
            "{ not valid json"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn voice_rpc_cloud_test_transcribe_and_cancel_roundtrip() {
        use axum::{
            http::{HeaderMap, StatusCode},
            routing::{get, post},
            Router,
        };
        use base64::Engine as _;

        let (dir, store, router, events) = setup_router("voice-rpc-live");
        let app = Router::new()
            .route(
                "/v1/models",
                get(|headers: HeaderMap| async move {
                    let ok = headers
                        .get(reqwest::header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        == Some("Bearer live-voice-key");
                    if ok {
                        StatusCode::OK
                    } else {
                        StatusCode::UNAUTHORIZED
                    }
                }),
            )
            .route(
                "/v1/audio/transcriptions",
                post(|| async {
                    (
                        StatusCode::OK,
                        json!({ "text": "<|zh|> 语音测试通过" }).to_string(),
                    )
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        // 1. flint_voice_test_cloud hits real endpoint (200 vs 401)
        let ok_probe = router
            .dispatch(
                "flint_voice_test_cloud",
                json!({
                    "request": {
                        "baseUrl": format!("http://{addr}/v1"),
                        "apiKey": "live-voice-key",
                        "provider": "cloud"
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(ok_probe["success"], true);

        let bad_probe = router
            .dispatch(
                "flint_voice_test_cloud",
                json!({
                    "request": {
                        "baseUrl": format!("http://{addr}/v1"),
                        "apiKey": "wrong-key",
                        "provider": "cloud"
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(bad_probe["success"], false);

        // 2. flint_voice_transcribe via cloud provider executes real HTTP ASR
        store
            .config_store
            .set_path(
                "app.ai_experience.voice_input",
                json!({
                    "provider": "cloud",
                    "cloud_base_url": format!("http://{addr}/v1"),
                    "cloud_api_key": "live-voice-key",
                    "cloud_model_id": "test-asr",
                    "default_language": "zh"
                }),
                &events,
            )
            .await
            .unwrap();

        let wav = voice_input_runtime::encode_pcm16_wav(&vec![1000i16; 3200], 16_000);
        let wav_b64 = base64::engine::general_purpose::STANDARD.encode(wav);
        let transcribed = router
            .dispatch(
                "flint_voice_transcribe",
                json!({ "request": { "wavBase64": wav_b64 } }),
                events.clone(),
            )
            .await;
        assert!(transcribed.error.is_none(), "{:?}", transcribed.error);
        let body = transcribed.result.unwrap();
        assert_eq!(body["text"], "语音测试通过");
        assert_eq!(body["provider"], "cloud");
        assert_eq!(body["modelId"], "test-asr");

        // 3. flint_voice_cancel_download emits cancelled progress event
        let mut rx = events.subscribe();
        let cancelled = router
            .dispatch(
                "flint_voice_cancel_download",
                json!({ "request": { "modelId": "sensevoice-small-int8" } }),
                events.clone(),
            )
            .await;
        assert!(cancelled.error.is_none());
        let ev = rx.recv().await.expect("progress event");
        assert_eq!(ev.event, VOICE_PREPARATION_PROGRESS_EVENT);
        assert_eq!(ev.payload["modelId"], "sensevoice-small-int8");
        assert_eq!(ev.payload["preparation"]["phase"], "cancelled");

        server.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn security_spark_pip_open_and_slide_svg_render_reject_unsafe_inputs() {
        let (dir, _store, router, events) = setup_router("spark-pip-slide-security");

        // 1. flint_spark_pip_open rejects traversal / invalid appId and dangerous URL schemes
        for bad_id in ["../evil", "a/b", "a\\b", "foo..bar", "C:evil", ".hidden", "trail."] {
            let resp = router
                .dispatch(
                    "flint_spark_pip_open",
                    json!({ "request": { "appId": bad_id } }),
                    events.clone(),
                )
                .await;
            assert!(resp.error.is_some(), "expected error for bad appId={bad_id}");
        }
        for bad_url in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<script>alert(1)</script>",
            "vbscript:msgbox(1)",
            "https://example.com/bad\nurl",
        ] {
            let resp = router
                .dispatch(
                    "flint_spark_pip_open",
                    json!({ "request": { "appId": "com.flint.timer", "url": bad_url } }),
                    events.clone(),
                )
                .await;
            assert!(resp.error.is_some(), "expected error for bad url={bad_url}");
        }

        // Valid dotted Spark ID and whitelisted schemes succeed
        let ok_pip = router
            .dispatch(
                "flint_spark_pip_open",
                json!({
                    "request": {
                        "appId": "com.flint.timer",
                        "url": "spark://com.flint.timer.localhost/?surface=pip"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(ok_pip.error.is_none(), "{:?}", ok_pip.error);

        // 2. flint_spark_render_slide_page svg branch rejects script / event handlers / XXE /
        // XML namespace prefixes / entity-encoded URIs / SVG active tags / wrapper breakout / oversize
        for bad_html in [
            "<div><script>alert(1)</script></div>",
            "<svg:script>alert(1)</svg:script>",
            "<x:script xmlns:x=\"http://www.w3.org/2000/svg\">alert(1)</x:script>",
            "<img src=\"x\" onerror=\"alert(1)\" />",
            "<a href=\"javascript:alert(1)\">click</a>",
            "<a href=\"&#x6a;&#x61;&#x76;&#x61;&#x73;&#x63;&#x72;&#x69;&#x70;&#x74;:alert(1)\">hex</a>",
            "<a href=\"&#106;ava&#x09;script:alert(1)\">dec-tab</a>",
            "<a href=\"data:text/html,<p>x</p>\">data-html</a>",
            "<a href=\"data&#58;text/html;base64,PHNjcmlwdD4=\">data-entity</a>",
            "<animate attributeName=\"href\" to=\"javascript:alert(1)\" />",
            "<set attributeName=\"onbegin\" to=\"alert(1)\" />",
            "<use href=\"https://evil.example/a.svg#x\" />",
            "<style>body{background:url(https://evil.example/x)}</style>",
            "<svg><circle r=\"1\"/></svg>",
            "<div xmlns=\"http://www.w3.org/2000/svg\">x</div>",
            "</div></foreignObject><script>alert(1)</script>",
            "</div><p>unbalanced close</p>",
            "</foreignObject><p>breakout</p>",
            "<!DOCTYPE svg [<!ENTITY xxe SYSTEM \"file:///etc/passwd\">]><div>&xxe;</div>",
            "<?xml-stylesheet type=\"text/xsl\" href=\"evil.xsl\"?>",
        ] {
            let resp = router
                .dispatch(
                    "flint_spark_render_slide_page",
                    json!({ "request": { "html": bad_html, "format": "svg" } }),
                    events.clone(),
                )
                .await;
            assert!(resp.error.is_some(), "expected error for bad svg html={bad_html}");
        }
        let huge = "a".repeat(MAX_SLIDE_HTML_BYTES + 1);
        let huge_resp = router
            .dispatch(
                "flint_spark_render_slide_page",
                json!({ "request": { "html": huge, "format": "svg" } }),
                events.clone(),
            )
            .await;
        assert!(huge_resp.error.is_some(), "expected size-limit error");

        // Clean slide HTML with balanced <div> renders normally (even with words like "data-version" / "action")
        let ok_svg = router
            .dispatch(
                "flint_spark_render_slide_page",
                json!({
                    "request": {
                        "html": "<section data-version=\"1\"><div><h1>Q4 Summary</h1><p>Action items &amp; results</p></div></section>",
                        "format": "svg"
                    }
                }),
                events,
            )
            .await;
        assert!(ok_svg.error.is_none(), "{:?}", ok_svg.error);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn spark_compile_for_install_injects_runtime_bridge_dialog_and_theme() {
        let dir = std::env::temp_dir().join(format!("flint_spark_compile_test_{}", now_ms()));
        let record = SparkRecord {
            id: "builtin-flint-wave".to_string(),
            name: "Flint Wave".to_string(),
            description: String::new(),
            icon: default_spark_icon(),
            category: "media".to_string(),
            tags: Vec::new(),
            version: 2,
            created_at: 1,
            updated_at: 1,
            permissions: json!({
                "fs": { "read": ["*"], "write": ["{appdata}"] },
                "net": { "allow": ["*"] },
                "node": { "enabled": true }
            }),
            chrome: None,
            runtime: None,
            runtime_profile: Some("compatibility".to_string()),
            i18n: None,
            display_name: None,
            spark_surfaces: None,
            source: SparkSource {
                html: "<div id=\"root\">wave</div>".to_string(),
                css: "body { color: var(--openbitfun-text); }".to_string(),
                ui_js: "console.log(window.app?.dialog?.open);".to_string(),
                esm_dependencies: Vec::new(),
                worker_js: String::new(),
                npm_dependencies: Vec::new(),
            },
            compiled_html: String::new(),
            ai_context: None,
        };

        let compiled = record
            .compile_for_install(&dir)
            .expect("compile_for_install should succeed");
        assert!(compiled.contains("window.app = app;"));
        assert!(compiled.contains("_rpc('dialog.open'"));
        assert!(compiled.contains("id=\"openbitfun-appearance-default\""));
        assert!(compiled.contains("id=\"flint-spark-ui\""));
        assert!(compiled.contains("openbitfun/request-appearance"));
    }

    #[test]
    fn load_spark_record_prefers_newer_builtin_meta_and_reads_style_css() {
        let (dir, store, _router, _bus) = setup_router("spark-load-newer-meta");
        let spark_dir = store.sparks_root_dir().join("builtin-ppt-live");
        let source_dir = spark_dir.join("source");
        fs::create_dir_all(&source_dir).unwrap();

        // Simulate a stale daemon-rpc spark.json left over from an older version (v262)
        // alongside freshly seeded v264 meta.json + source/style.css + compiled.html.
        fs::write(
            spark_dir.join("spark.json"),
            serde_json::to_string_pretty(&json!({
                "id": "builtin-ppt-live",
                "name": "PPT Live",
                "version": 262,
                "created_at": 1000,
                "updated_at": 1000,
                "source": {
                    "html": "<div class=\"old-v1\"></div>",
                    "css": "",
                    "ui_js": "// old v1",
                    "worker_js": ""
                },
                "compiled_html": "<html><body>old v1</body></html>"
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            spark_dir.join("meta.json"),
            serde_json::to_string_pretty(&json!({
                "id": "builtin-ppt-live",
                "name": "PPT Live",
                "version": 264,
                "created_at": 1000,
                "updated_at": 2000
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(source_dir.join("index.html"), "<div id=\"root\"></div>").unwrap();
        fs::write(source_dir.join("style.css"), ".ppt-studio-root { height: 100%; }").unwrap();
        fs::write(source_dir.join("styles.css"), "").unwrap();
        fs::write(source_dir.join("ui.js"), "// new v2").unwrap();
        fs::write(source_dir.join("worker.js"), "").unwrap();
        fs::write(
            spark_dir.join("compiled.html"),
            "<!DOCTYPE html><html><body><div id=\"root\"></div></body></html>",
        )
        .unwrap();

        let loaded = store
            .load_spark_record("builtin-ppt-live")
            .expect("should load newer meta.json over stale spark.json");
        assert_eq!(loaded.version, 264);
        assert_eq!(loaded.source.html, "<div id=\"root\"></div>");
        assert_eq!(loaded.source.css, ".ppt-studio-root { height: 100%; }");
        assert_eq!(loaded.source.ui_js, "// new v2");
        assert!(loaded.compiled_html.contains("id=\"root\""));

        let _ = fs::remove_dir_all(&dir);
    }
}

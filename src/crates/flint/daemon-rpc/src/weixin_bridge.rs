//! Native Weixin iLink bidirectional bridge for `flint-daemon`.
//!
//! Responsibilities:
//! - QR scan login & auto-refresh polling (`weixin_qr_start`, `weixin_qr_poll`)
//! - Lifecycle & configuration RPCs (`weixin_start`, `weixin_stop`, `weixin_status`, `weixin_update_config`)
//! - Credential & state persistence at `~/.flint/weixin_bot.json` (never logs tokens)
//! - Single-owner privacy isolation (locks to the first bound peer; ignores strangers)
//! - Bidirectional chat routing through `DaemonRouter` (`create_session`, `start_dialog_turn`,
//!   `start_acp_dialog_turn`) with `/new` and `/switch <assistant>` commands
//! - 9-message proactive push quota tracking (`ret=-2` circuit breaker) + bounded outbound resend queue
//! - Proactive send helpers powering the built-in `wechat_send_message` / `wechat_send_file` MCP tools

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use log::{debug, info, warn};
use openbitfun_core::service::remote_connect::bot::weixin::{
    self, body_from_message, chunk_text_for_weixin, context_token, has_inbound_file_items,
    has_inbound_image_items, has_unsupported_media_items, is_user_message, peer_id,
    sanitize_text_for_weixin, suggested_long_poll_timeout, updates_failed, weixin_reply_count,
    WeixinConfig, WeixinFileContent, WeixinProviderClient, WeixinPushQuotaLedger,
    WeixinQrPollResponse, WeixinQrPollStatus, WeixinQrStartResponse, WeixinUndeliveredText,
    DEFAULT_BASE_URL, MAX_WEIXIN_FILE_BYTES, WEIXIN_PROACTIVE_QUOTA_MAX,
    WEIXIN_SESSION_EXPIRED_ERRCODE,
};
use qrcode::{render::svg, QrCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{Mutex, RwLock};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::config::{unwrap_request, FlintStorageRoots};
use crate::sessions::SessionStore;
use crate::workspace::{WorkspaceInfoDto, WorkspaceStore};
use crate::{DaemonEventBus, DaemonRouter};

/// Host event emitted whenever WeChat connection, config, quota, or binding state changes.
pub const WEIXIN_STATUS_CHANGED_EVENT: &str = "weixin://status-changed";

const WEIXIN_STATE_FILE_NAME: &str = "weixin_bot.json";
const DEFAULT_LONG_POLL_TIMEOUT: Duration = Duration::from_secs(35);
const INBOUND_TURN_TIMEOUT: Duration = Duration::from_secs(600);
const MAX_PENDING_OUTBOUND_ITEMS: usize = 20;
const MAX_PENDING_OUTBOUND_BYTES: usize = 16 * 1024;
const WEIXIN_POLL_ERROR_BACKOFF_BASE_SECS: u64 = 2;
const WEIXIN_POLL_ERROR_BACKOFF_MAX_SECS: u64 = 30;

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn default_proactive_push_enabled() -> bool {
    true
}

// ============================================================================
// Persisted State & DTOs
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueuedOutboundNotice {
    pub text: String,
    pub queued_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct WeixinPersistedState {
    pub enabled: bool,
    pub credentials: Option<WeixinConfig>,
    pub owner_peer_id: Option<String>,
    pub owner_context_token: Option<String>,
    pub default_assistant_id: Option<String>,
    pub active_assistant_id: Option<String>,
    pub active_session_id: Option<String>,
    #[serde(default = "default_proactive_push_enabled")]
    pub proactive_push_enabled: bool,
    pub quota: WeixinPushQuotaLedger,
    pub pending_outbound: Vec<QueuedOutboundNotice>,
    pub sync_buf: String,
}

impl Default for WeixinPersistedState {
    fn default() -> Self {
        Self {
            enabled: false,
            credentials: None,
            owner_peer_id: None,
            owner_context_token: None,
            default_assistant_id: None,
            active_assistant_id: None,
            active_session_id: None,
            proactive_push_enabled: true,
            quota: WeixinPushQuotaLedger::new_unprimed(),
            pending_outbound: Vec::new(),
            sync_buf: String::new(),
        }
    }
}

/// Public QR start DTO returned over Daemon JSON-RPC (adds offline `qr_svg`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WeixinQrStartRpcResponse {
    pub session_key: String,
    pub qr_image_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub qr_svg: Option<String>,
    pub message: String,
}

/// Public QR poll DTO returned over Daemon JSON-RPC (adds offline `qr_svg` on refresh).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WeixinQrPollRpcResponse {
    pub status: WeixinQrPollStatus,
    pub message: String,
    pub qr_image_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub qr_svg: Option<String>,
    pub ilink_token: Option<String>,
    pub bot_account_id: Option<String>,
    pub base_url: Option<String>,
}

/// Public status snapshot returned by `weixin_status`, `weixin_start`,
/// `weixin_stop`, `weixin_update_config`, and `weixin://status-changed`.
///
/// Intentionally omits `ilink_token` and `owner_context_token`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WeixinStatusResponse {
    pub connected: bool,
    pub running: bool,
    pub has_credentials: bool,
    pub requires_login: bool,
    pub bot_account_id: Option<String>,
    pub owner_bound: bool,
    pub owner_peer_hint: Option<String>,
    pub default_assistant_id: Option<String>,
    pub active_assistant_id: Option<String>,
    pub active_assistant_name: Option<String>,
    pub active_session_id: Option<String>,
    pub proactive_push_enabled: bool,
    pub quota_remaining: u32,
    pub quota_max: u32,
    pub quota_exhausted: bool,
    pub pending_outbound_count: usize,
    pub last_error: Option<String>,
    pub last_inbound_at_ms: Option<i64>,
    pub last_outbound_at_ms: Option<i64>,
}

// ============================================================================
// Pure Domain Helpers (Single-Owner Isolation, Commands, Queue, QR SVG)
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeerAuthDecision {
    /// First bound owner locked now.
    BoundNewOwner,
    /// Matches previously bound owner.
    AuthorizedOwner,
    /// Non-owner peer; must be ignored completely.
    RejectedStranger,
}

/// Enforces single-owner privacy isolation: locks onto the first peer that
/// messages this bot after QR linking, and rejects all other peers.
pub fn evaluate_single_owner_peer(
    owner_peer_id: &mut Option<String>,
    incoming_peer_id: &str,
) -> PeerAuthDecision {
    let incoming = incoming_peer_id.trim();
    if incoming.is_empty() {
        return PeerAuthDecision::RejectedStranger;
    }
    match owner_peer_id.as_deref().map(str::trim) {
        None | Some("") => {
            *owner_peer_id = Some(incoming.to_string());
            PeerAuthDecision::BoundNewOwner
        }
        Some(existing) if existing == incoming => PeerAuthDecision::AuthorizedOwner,
        Some(_) => PeerAuthDecision::RejectedStranger,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WeixinInboundCommand {
    /// `/new` or `/new <initial_prompt>`
    NewSession { initial_prompt: Option<String> },
    /// `/switch` (list assistants) or `/switch <target>`
    SwitchAssistant { target: Option<String> },
    /// Ordinary user message
    Chat(String),
}

pub fn parse_weixin_command(raw: &str) -> WeixinInboundCommand {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return WeixinInboundCommand::Chat(String::new());
    }
    let mut parts = trimmed.splitn(2, char::is_whitespace);
    let head = parts.next().unwrap_or_default();
    let rest = parts
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    match head.to_ascii_lowercase().as_str() {
        "/new" => WeixinInboundCommand::NewSession {
            initial_prompt: rest,
        },
        "/switch" => WeixinInboundCommand::SwitchAssistant { target: rest },
        _ => WeixinInboundCommand::Chat(trimmed.to_string()),
    }
}

/// Enqueues an outbound notice into the bounded buffer (max 20 items & 16 KiB total).
pub fn enqueue_pending_outbound(
    queue: &mut Vec<QueuedOutboundNotice>,
    raw_text: &str,
    now_ms: i64,
) -> bool {
    let text = raw_text.trim();
    if text.is_empty() {
        return false;
    }
    let clipped = if text.len() > MAX_PENDING_OUTBOUND_BYTES {
        let mut end = MAX_PENDING_OUTBOUND_BYTES;
        while end > 0 && !text.is_char_boundary(end) {
            end -= 1;
        }
        text[..end].to_string()
    } else {
        text.to_string()
    };

    queue.push(QueuedOutboundNotice {
        text: clipped,
        queued_at_ms: now_ms,
    });

    while queue.len() > MAX_PENDING_OUTBOUND_ITEMS {
        queue.remove(0);
    }
    let mut total_bytes: usize = queue.iter().map(|item| item.text.len()).sum();
    while queue.len() > 1 && total_bytes > MAX_PENDING_OUTBOUND_BYTES {
        let removed = queue.remove(0);
        total_bytes = total_bytes.saturating_sub(removed.text.len());
    }
    true
}

/// Coalesces buffered outbound notices into a single readable digest so flushing
/// spends minimal quota slots once the user refreshes the 9-message window.
pub fn coalesce_pending_outbound(notices: &[QueuedOutboundNotice]) -> Option<String> {
    if notices.is_empty() {
        return None;
    }
    if notices.len() == 1 {
        return Some(notices[0].text.clone());
    }
    let mut out = format!("以下是此前待发送的 {} 条通知：\n\n", notices.len());
    for (idx, item) in notices.iter().enumerate() {
        out.push_str(&format!("{}. {}\n\n", idx + 1, item.text.trim()));
    }
    Some(out.trim_end().to_string())
}

pub fn mask_peer_id(peer: &str) -> String {
    let chars: Vec<char> = peer.trim().chars().collect();
    if chars.len() <= 6 {
        return "***".to_string();
    }
    let prefix: String = chars[..3].iter().collect();
    let suffix: String = chars[chars.len() - 4..].iter().collect();
    format!("{prefix}***{suffix}")
}

fn render_qr_svg_if_content(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with("data:image/") {
        return None;
    }
    let code = QrCode::new(trimmed.as_bytes()).ok()?;
    let rendered = code
        .render::<svg::Color<'_>>()
        .min_dimensions(220, 220)
        .quiet_zone(true)
        .dark_color(svg::Color("#111111"))
        .light_color(svg::Color("#ffffff"))
        .build();
    Some(rendered)
}

fn sanitize_inbound_filename(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("file.bin");
    let cleaned: String = base
        .chars()
        .take(100)
        .map(|ch| {
            if ch.is_control() || "<>:\"|?*".contains(ch) {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches([' ', '.']);
    if trimmed.is_empty() {
        "file.bin".to_string()
    } else {
        trimmed.to_string()
    }
}

fn detect_mime_for_path(path: &Path) -> &'static str {
    openbitfun_core::service::remote_connect::bot::detect_remote_mime_type(path)
}

fn write_persisted_state_atomic(path: &Path, state: &WeixinPersistedState) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("Failed to create weixin state directory: {err}"))?;
    }
    let serialized = serde_json::to_vec_pretty(state)
        .map_err(|err| format!("Failed to serialize weixin state: {err}"))?;
    let tmp_path = path.with_extension(format!(
        "json.tmp.{}.{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let write_res = (|| -> std::io::Result<()> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp_path)?;
        file.write_all(&serialized)?;
        file.sync_all()
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to write weixin state temp file: {err}"));
    }
    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to persist weixin state: {err}"));
    }
    Ok(())
}

fn load_persisted_state(path: &Path) -> WeixinPersistedState {
    match fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
        Err(_) => WeixinPersistedState::default(),
    }
}

fn percent_decode_path(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn strip_local_file_uri_prefix(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix("file:///") {
        let decoded = percent_decode_path(rest);
        // Preserve Windows drive letter (`C:/...`), otherwise restore leading `/` on Unix.
        let bytes = decoded.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            decoded
        } else {
            format!("/{decoded}")
        }
    } else if let Some(rest) = raw.strip_prefix("file://") {
        percent_decode_path(rest)
    } else if let Some(rest) = raw.strip_prefix("computer://") {
        percent_decode_path(rest)
    } else {
        raw.to_string()
    }
}

fn is_blocked_sensitive_send_path(
    canonical: &Path,
    blocked_state_path: Option<&Path>,
    blocked_weixin_dir: Option<&Path>,
) -> bool {
    if let Some(state_path) = blocked_state_path {
        if let Ok(canon_state) = dunce::canonicalize(state_path) {
            if canonical == canon_state {
                return true;
            }
        } else if canonical == state_path {
            return true;
        }
    }
    if let Some(wx_dir) = blocked_weixin_dir {
        if let Ok(canon_dir) = dunce::canonicalize(wx_dir) {
            if canonical.starts_with(&canon_dir) {
                return true;
            }
        }
    }
    let components_lower: Vec<String> = canonical
        .components()
        .map(|c| c.as_os_str().to_string_lossy().to_ascii_lowercase())
        .collect();
    if components_lower
        .iter()
        .any(|part| matches!(part.as_str(), ".ssh" | ".gnupg"))
    {
        return true;
    }
    if components_lower
        .windows(2)
        .any(|w| w[0] == ".aws" && matches!(w[1].as_str(), "credentials" | "config"))
    {
        return true;
    }
    if let Some(file_name) = canonical
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
    {
        if file_name == WEIXIN_STATE_FILE_NAME
            || file_name.ends_with("_context_tokens.json")
            || file_name.ends_with("_get_updates_buf.txt")
        {
            return true;
        }
        if file_name == ".env"
            || (file_name.starts_with(".env.")
                && !matches!(
                    file_name.as_str(),
                    ".env.example" | ".env.sample" | ".env.template"
                ))
        {
            return true;
        }
    }
    false
}

fn resolve_local_send_path(
    raw: &str,
    workspace_root: Option<&Path>,
    blocked_state_path: Option<&Path>,
    blocked_weixin_dir: Option<&Path>,
) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("文件路径不能为空".to_string());
    }
    let stripped = strip_local_file_uri_prefix(trimmed);
    let candidate = PathBuf::from(&stripped);
    let resolved = if candidate.is_absolute() {
        if candidate
            .components()
            .any(|component| component == Component::ParentDir)
        {
            return Err("文件路径不允许包含 '..' 越权跳转".to_string());
        }
        candidate
    } else {
        if candidate
            .components()
            .any(|component| component == Component::ParentDir)
        {
            return Err("相对路径不允许包含 '..' 越权跳转".to_string());
        }
        let base = workspace_root
            .ok_or_else(|| "请提供绝对路径，或在有效工作区内使用相对路径".to_string())?;
        base.join(candidate)
    };
    let canonical = dunce::canonicalize(&resolved)
        .map_err(|_| format!("文件不存在或无法访问：{}", resolved.display()))?;
    if !canonical.is_file() {
        return Err(format!("路径不是普通文件：{}", canonical.display()));
    }
    if is_blocked_sensitive_send_path(&canonical, blocked_state_path, blocked_weixin_dir) {
        return Err("出于安全考虑，禁止通过微信发送凭据、密钥或微信状态文件".to_string());
    }
    Ok(canonical)
}

/// Builds an `ImageContextData`-compatible (snake_case) JSON payload for both
/// `start_acp_dialog_turn` and native `start_dialog_turn`.
fn build_inbound_image_context(id: String, mime_type: &str, name: &str, data_url: String) -> Value {
    json!({
        "id": id,
        "image_path": Value::Null,
        "data_url": data_url,
        "mime_type": mime_type,
        "metadata": { "name": name },
    })
}

/// Filters out internal reasoning/thinking stream chunks emitted by either the
/// native Flint kernel (`contentType: "thinking"`) or ACP clients.
fn should_include_weixin_text_chunk(payload: &Value) -> bool {
    if payload
        .get("isThinkingEnd")
        .or_else(|| payload.get("is_thinking_end"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        return false;
    }
    for key in [
        "contentType",
        "content_type",
        "channel",
        "kind",
        "streamType",
        "stream_type",
    ] {
        if let Some(tag) = payload.get(key).and_then(Value::as_str) {
            if matches!(
                tag.trim().to_ascii_lowercase().as_str(),
                "thinking" | "reasoning" | "thought"
            ) {
                return false;
            }
        }
    }
    true
}

fn resolve_acp_client_id(assistant_ws: Option<&WorkspaceInfoDto>) -> Option<String> {
    let ws = assistant_ws?;
    if let Some(harness) = crate::acp_bridge::DaemonAcpBridge::external_acp_harness_id(ws) {
        let stripped = harness
            .strip_prefix("acp:")
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(id) = stripped {
            return Some(id.to_string());
        }
        if !harness.eq_ignore_ascii_case("acp") {
            return Some(harness.to_string());
        }
    }
    if let Some(harness) = ws.harness_type.as_deref().map(str::trim) {
        if let Some(id) = harness
            .strip_prefix("acp:")
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(id.to_string());
        }
    }
    ws.metadata
        .as_ref()
        .and_then(|m| m.get("acpClientId").or_else(|| m.get("clientId")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn is_acp_turn(session_id: &str, assistant_ws: Option<&WorkspaceInfoDto>) -> bool {
    session_id.starts_with("acp:") || resolve_acp_client_id(assistant_ws).is_some()
}

fn find_matching_assistant<'a>(
    assistants: &'a [WorkspaceInfoDto],
    selector: &str,
) -> Option<&'a WorkspaceInfoDto> {
    let target = selector.trim();
    if target.is_empty() {
        return None;
    }
    // 1. Exact ID or assistant_id
    if let Some(found) = assistants.iter().find(|ws| {
        ws.id == target || ws.assistant_id.as_deref() == Some(target)
    }) {
        return Some(found);
    }
    // 2. Case-insensitive exact name
    if let Some(found) = assistants
        .iter()
        .find(|ws| ws.name.trim().eq_ignore_ascii_case(target))
    {
        return Some(found);
    }
    // 3. Unique substring match on name
    let target_lower = target.to_ascii_lowercase();
    let matches: Vec<&WorkspaceInfoDto> = assistants
        .iter()
        .filter(|ws| ws.name.to_ascii_lowercase().contains(&target_lower))
        .collect();
    if matches.len() == 1 {
        return Some(matches[0]);
    }
    None
}

// ============================================================================
// DaemonWeixinBridge
// ============================================================================

struct ActivePollingLoop {
    cancel: CancellationToken,
    client: Arc<WeixinProviderClient>,
    task: JoinHandle<()>,
}

pub struct DaemonWeixinBridge {
    state_path: PathBuf,
    weixin_dir: PathBuf,
    inbound_media_dir: PathBuf,
    state: Arc<RwLock<WeixinPersistedState>>,
    last_error: Arc<RwLock<Option<String>>>,
    active_loop: Arc<Mutex<Option<ActivePollingLoop>>>,
    lifecycle_lock: Arc<Mutex<()>>,
    outbound_lock: Arc<Mutex<()>>,
    turn_lock: Arc<Mutex<()>>,
    workspace_store: Arc<WorkspaceStore>,
    _session_store: Arc<SessionStore>,
    router: OnceLock<Arc<DaemonRouter>>,
    events: RwLock<Option<DaemonEventBus>>,
}

impl DaemonWeixinBridge {
    pub fn with_roots(
        roots: &FlintStorageRoots,
        workspace_store: Arc<WorkspaceStore>,
        session_store: Arc<SessionStore>,
    ) -> Self {
        let state_path = roots.product_home_dir.join(WEIXIN_STATE_FILE_NAME);
        let weixin_dir = roots.product_home_dir.join("weixin");
        let inbound_media_dir = weixin_dir.join("inbox");
        let loaded = load_persisted_state(&state_path);
        Self {
            state_path,
            weixin_dir,
            inbound_media_dir,
            state: Arc::new(RwLock::new(loaded)),
            last_error: Arc::new(RwLock::new(None)),
            active_loop: Arc::new(Mutex::new(None)),
            lifecycle_lock: Arc::new(Mutex::new(())),
            outbound_lock: Arc::new(Mutex::new(())),
            turn_lock: Arc::new(Mutex::new(())),
            workspace_store,
            _session_store: session_store,
            router: OnceLock::new(),
            events: RwLock::new(None),
        }
    }

    pub fn attach_router(&self, router: &Arc<DaemonRouter>) {
        let _ = self.router.set(Arc::clone(router));
    }

    pub async fn attach_event_bus(&self, events: DaemonEventBus) {
        *self.events.write().await = Some(events);
    }

    pub fn state_path(&self) -> &Path {
        &self.state_path
    }

    async fn persist_state(&self, state: &WeixinPersistedState) -> Result<(), String> {
        write_persisted_state_atomic(&self.state_path, state)
    }

    async fn emit_status_changed(&self) {
        let bus = self.events.read().await.clone();
        if let Some(bus) = bus {
            let status = self.status().await;
            if let Ok(payload) = serde_json::to_value(&status) {
                bus.emit(WEIXIN_STATUS_CHANGED_EVENT, payload);
            }
        }
    }

    /// Auto-starts polling on daemon startup if credentials are persisted and enabled.
    pub async fn start_if_enabled(self: &Arc<Self>, router: &Arc<DaemonRouter>, events: DaemonEventBus) {
        self.attach_router(router);
        self.attach_event_bus(events).await;
        let should_start = {
            let guard = self.state.read().await;
            guard.enabled && guard.credentials.is_some()
        };
        if should_start {
            if let Err(err) = self.start(None).await {
                warn!("weixin_bridge: auto-start failed: {err}");
            }
        }
    }

    pub async fn shutdown(&self) {
        let _lifecycle = self.lifecycle_lock.lock().await;
        self.stop_polling_loop_only().await;
    }

    pub async fn status(&self) -> WeixinStatusResponse {
        let state = self.state.read().await.clone();
        let last_error = self.last_error.read().await.clone();
        let (running, requires_login) = {
            let guard = self.active_loop.lock().await;
            match guard.as_ref() {
                Some(active) => (!active.task.is_finished(), active.client.requires_login()),
                None => (false, false),
            }
        };

        let assistants = self.workspace_store.get_assistant_workspaces().await;
        let effective_assistant_id = state
            .active_assistant_id
            .clone()
            .or_else(|| state.default_assistant_id.clone());
        let active_assistant_name = effective_assistant_id
            .as_deref()
            .and_then(|id| find_matching_assistant(&assistants, id))
            .or_else(|| assistants.first())
            .map(|ws| ws.name.clone());

        let has_credentials = state.credentials.is_some();
        WeixinStatusResponse {
            connected: running && has_credentials && !requires_login,
            running,
            has_credentials,
            requires_login,
            bot_account_id: state.credentials.as_ref().map(|c| c.bot_account_id.clone()),
            owner_bound: state.owner_peer_id.is_some(),
            owner_peer_hint: state.owner_peer_id.as_deref().map(mask_peer_id),
            default_assistant_id: state.default_assistant_id.clone(),
            active_assistant_id: effective_assistant_id,
            active_assistant_name,
            active_session_id: state.active_session_id.clone(),
            proactive_push_enabled: state.proactive_push_enabled,
            quota_remaining: state.quota.remaining(),
            quota_max: state.quota.max_quota.max(WEIXIN_PROACTIVE_QUOTA_MAX),
            quota_exhausted: state.quota.is_exhausted(),
            pending_outbound_count: state.pending_outbound.len(),
            last_error,
            last_inbound_at_ms: state.quota.last_inbound_at_ms,
            last_outbound_at_ms: state.quota.last_outbound_at_ms,
        }
    }

    pub async fn qr_start(
        &self,
        base_url_override: Option<String>,
    ) -> Result<WeixinQrStartRpcResponse, String> {
        let (existing_token, existing_account, existing_base) = {
            let guard = self.state.read().await;
            match guard.credentials.as_ref() {
                Some(cred) => (
                    Some(cred.ilink_token.clone()),
                    Some(cred.bot_account_id.clone()),
                    Some(cred.base_url.clone()),
                ),
                None => (None, None, None),
            }
        };
        let resp: WeixinQrStartResponse = weixin::weixin_qr_start(
            base_url_override.or(existing_base),
            existing_token,
            existing_account,
        )
        .await
        .map_err(|err| err.to_string())?;
        let qr_svg = render_qr_svg_if_content(&resp.qr_image_url);
        Ok(WeixinQrStartRpcResponse {
            session_key: resp.session_key,
            qr_image_url: resp.qr_image_url,
            qr_svg,
            message: resp.message,
        })
    }

    pub async fn qr_poll(
        self: &Arc<Self>,
        session_key: &str,
        base_url_override: Option<String>,
        verify_code: Option<String>,
    ) -> Result<WeixinQrPollRpcResponse, String> {
        let resp: WeixinQrPollResponse =
            weixin::weixin_qr_poll(session_key, base_url_override, verify_code)
                .await
                .map_err(|err| err.to_string())?;

        let qr_svg = resp
            .qr_image_url
            .as_deref()
            .and_then(render_qr_svg_if_content);

        if resp.status == WeixinQrPollStatus::Confirmed {
            if let (Some(token), Some(account_id)) = (
                resp.ilink_token.clone().filter(|s| !s.trim().is_empty()),
                resp.bot_account_id.clone().filter(|s| !s.trim().is_empty()),
            ) {
                let base_url = resp
                    .base_url
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| DEFAULT_BASE_URL.to_string());
                let config = WeixinConfig {
                    ilink_token: token,
                    base_url,
                    bot_account_id: account_id,
                };
                self.start(Some(config)).await?;
            }
        }

        // Do not echo raw ilink_token back to UI when persisted locally; keep account/base_url.
        Ok(WeixinQrPollRpcResponse {
            status: resp.status,
            message: resp.message,
            qr_image_url: resp.qr_image_url,
            qr_svg,
            ilink_token: None,
            bot_account_id: resp.bot_account_id,
            base_url: resp.base_url,
        })
    }

    pub async fn start(
        self: &Arc<Self>,
        new_credentials: Option<WeixinConfig>,
    ) -> Result<WeixinStatusResponse, String> {
        let _lifecycle = self.lifecycle_lock.lock().await;
        let effective_config = {
            let mut guard = self.state.write().await;
            if let Some(cred) = new_credentials {
                if cred.ilink_token.trim().is_empty() || cred.bot_account_id.trim().is_empty() {
                    return Err("微信凭据不完整，请重新扫码登录".to_string());
                }
                let account_changed = guard
                    .credentials
                    .as_ref()
                    .is_some_and(|old| old.bot_account_id != cred.bot_account_id);
                if account_changed {
                    guard.owner_peer_id = None;
                    guard.owner_context_token = None;
                    guard.active_session_id = None;
                    guard.sync_buf.clear();
                    guard.quota = WeixinPushQuotaLedger::new_unprimed();
                    guard.pending_outbound.clear();
                }
                guard.credentials = Some(cred);
            }
            let Some(cred) = guard.credentials.clone() else {
                return Err("尚未扫码登录微信，请先点击「微信扫码连接」".to_string());
            };
            guard.enabled = true;
            self.persist_state(&guard).await?;
            cred
        };

        // Stop any previous polling loop before starting a fresh one.
        self.stop_polling_loop_only().await;
        *self.last_error.write().await = None;

        let client = Arc::new(WeixinProviderClient::new(effective_config.clone()));
        if let Err(err) = client.notify_start().await {
            debug!("weixin_bridge: notify_start non-fatal error: {err}");
        }

        let cancel = CancellationToken::new();
        let bridge = Arc::clone(self);
        let client_for_task = Arc::clone(&client);
        let cancel_for_task = cancel.clone();
        let task = tokio::spawn(async move {
            bridge.run_poll_loop(client_for_task, cancel_for_task).await;
        });

        *self.active_loop.lock().await = Some(ActivePollingLoop {
            cancel,
            client,
            task,
        });

        info!(
            "weixin_bridge: started polling loop for account '{}'",
            effective_config.bot_account_id
        );
        self.emit_status_changed().await;
        Ok(self.status().await)
    }

    async fn stop_polling_loop_only(&self) {
        let active = self.active_loop.lock().await.take();
        if let Some(loop_handle) = active {
            loop_handle.cancel.cancel();
            let _ = tokio::time::timeout(Duration::from_secs(2), loop_handle.task).await;
            let _ = tokio::time::timeout(Duration::from_secs(2), loop_handle.client.notify_stop())
                .await;
        }
    }

    pub async fn stop(&self, clear_credentials: bool) -> Result<WeixinStatusResponse, String> {
        let _lifecycle = self.lifecycle_lock.lock().await;
        self.stop_polling_loop_only().await;
        {
            let mut guard = self.state.write().await;
            guard.enabled = false;
            if clear_credentials {
                guard.credentials = None;
                guard.owner_peer_id = None;
                guard.owner_context_token = None;
                guard.active_session_id = None;
                guard.sync_buf.clear();
                guard.quota = WeixinPushQuotaLedger::new_unprimed();
                guard.pending_outbound.clear();
            }
            self.persist_state(&guard).await?;
        }
        *self.last_error.write().await = None;
        self.emit_status_changed().await;
        Ok(self.status().await)
    }

    pub async fn update_config(
        &self,
        default_assistant_id: Option<Option<String>>,
        proactive_push_enabled: Option<bool>,
    ) -> Result<WeixinStatusResponse, String> {
        {
            let mut guard = self.state.write().await;
            if let Some(next_assistant) = default_assistant_id {
                let normalized = next_assistant
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                if guard.default_assistant_id != normalized {
                    guard.default_assistant_id = normalized.clone();
                    guard.active_assistant_id = normalized;
                    guard.active_session_id = None;
                }
            }
            if let Some(push_enabled) = proactive_push_enabled {
                guard.proactive_push_enabled = push_enabled;
            }
            self.persist_state(&guard).await?;
        }
        self.emit_status_changed().await;
        Ok(self.status().await)
    }

    // ========================================================================
    // Long-Polling Loop & Inbound Processing
    // ========================================================================

    async fn run_poll_loop(
        self: Arc<Self>,
        client: Arc<WeixinProviderClient>,
        cancel: CancellationToken,
    ) {
        let bot_account_id = client.config().bot_account_id.clone();
        let mut sync_buf = {
            let guard = self.state.read().await;
            if !guard.sync_buf.is_empty() {
                guard.sync_buf.clone()
            } else {
                weixin::load_sync_buf(&bot_account_id)
            }
        };
        let mut poll_timeout = DEFAULT_LONG_POLL_TIMEOUT;
        let mut error_streak: u32 = 0;

        loop {
            if cancel.is_cancelled() {
                break;
            }

            let resp = tokio::select! {
                biased;
                _ = cancel.cancelled() => break,
                res = client.get_updates_once(&sync_buf, poll_timeout) => res,
            };

            match resp {
                Ok(value) => {
                    poll_timeout = suggested_long_poll_timeout(&value, poll_timeout);
                    if updates_failed(&value) {
                        let ret = value["ret"].as_i64().unwrap_or(0);
                        let errcode = value["errcode"].as_i64().unwrap_or(0);
                        if ret == WEIXIN_SESSION_EXPIRED_ERRCODE
                            || errcode == WEIXIN_SESSION_EXPIRED_ERRCODE
                        {
                            *self.last_error.write().await =
                                Some("微信登录态已失效（-14），请重新扫码连接".to_string());
                            self.emit_status_changed().await;
                        } else {
                            let errmsg = value["errmsg"].as_str().unwrap_or("unknown");
                            *self.last_error.write().await =
                                Some(format!("微信轮询异常 (ret={ret}, errcode={errcode}): {errmsg}"));
                            self.emit_status_changed().await;
                        }
                        error_streak = error_streak.saturating_add(1);
                        let backoff = WEIXIN_POLL_ERROR_BACKOFF_BASE_SECS
                            .saturating_mul(1u64 << error_streak.min(4))
                            .min(WEIXIN_POLL_ERROR_BACKOFF_MAX_SECS);
                        tokio::select! {
                            biased;
                            _ = cancel.cancelled() => break,
                            _ = tokio::time::sleep(Duration::from_secs(backoff)) => {}
                        }
                        continue;
                    }

                    error_streak = 0;
                    if self.last_error.read().await.is_some() {
                        *self.last_error.write().await = None;
                        self.emit_status_changed().await;
                    }

                    if let Some(next_buf) = value["get_updates_buf"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                    {
                        if next_buf != sync_buf {
                            sync_buf = next_buf.to_string();
                            weixin::save_sync_buf(&bot_account_id, &sync_buf);
                            let mut guard = self.state.write().await;
                            guard.sync_buf = sync_buf.clone();
                            let _ = self.persist_state(&guard).await;
                        }
                    }

                    if let Some(msgs) = value["msgs"].as_array() {
                        for msg in msgs {
                            if cancel.is_cancelled() {
                                break;
                            }
                            self.handle_inbound_message(&client, msg).await;
                        }
                    }
                }
                Err(err) => {
                    warn!("weixin_bridge: get_updates failed: {err}");
                    *self.last_error.write().await = Some(format!("微信连接波动：{err}"));
                    self.emit_status_changed().await;
                    error_streak = error_streak.saturating_add(1);
                    let backoff = WEIXIN_POLL_ERROR_BACKOFF_BASE_SECS
                        .saturating_mul(1u64 << error_streak.min(4))
                        .min(WEIXIN_POLL_ERROR_BACKOFF_MAX_SECS);
                    tokio::select! {
                        biased;
                        _ = cancel.cancelled() => break,
                        _ = tokio::time::sleep(Duration::from_secs(backoff)) => {}
                    }
                }
            }
        }
    }

    async fn handle_inbound_message(&self, client: &Arc<WeixinProviderClient>, msg: &Value) {
        if !is_user_message(msg) {
            return;
        }
        let Some(incoming_peer) = peer_id(msg) else {
            return;
        };
        let Some(incoming_ctx_token) = context_token(msg) else {
            debug!("weixin_bridge: skipping inbound message without context_token");
            return;
        };

        // 1. Single-owner privacy isolation & quota refresh
        let pending_to_flush: Vec<QueuedOutboundNotice> = {
            let mut guard = self.state.write().await;
            let decision = evaluate_single_owner_peer(&mut guard.owner_peer_id, &incoming_peer);
            match decision {
                PeerAuthDecision::RejectedStranger => {
                    debug!(
                        "weixin_bridge: ignored inbound message from unauthorized peer {}",
                        mask_peer_id(&incoming_peer)
                    );
                    return;
                }
                PeerAuthDecision::BoundNewOwner => {
                    info!(
                        "weixin_bridge: locked single-owner peer {}",
                        mask_peer_id(&incoming_peer)
                    );
                }
                PeerAuthDecision::AuthorizedOwner => {}
            }

            guard.owner_context_token = Some(incoming_ctx_token.clone());
            guard.quota.on_inbound_message(now_unix_ms());
            // Respect the proactive push toggle before draining buffered notices.
            let drained = if guard.proactive_push_enabled {
                std::mem::take(&mut guard.pending_outbound)
            } else {
                Vec::new()
            };
            let _ = self.persist_state(&guard).await;
            drained
        };
        self.emit_status_changed().await;

        // 2. Flush any queued proactive notifications now that quota is refreshed to 9!
        // `deliver_text_with_client(..., true)` already re-enqueues only the undelivered
        // remainder on quota exhaustion or retryable failure, preventing double-enqueue.
        if !pending_to_flush.is_empty() {
            if let Some(digest) = coalesce_pending_outbound(&pending_to_flush) {
                if let Err(err) = self
                    .deliver_text_with_client(
                        client,
                        &incoming_peer,
                        &incoming_ctx_token,
                        &digest,
                        true,
                    )
                    .await
                {
                    warn!("weixin_bridge: failed flushing queued outbound notices: {err}");
                }
            }
        }

        // 3. Serialize conversational turns for the owner
        let _turn_guard = self.turn_lock.lock().await;

        let raw_text = body_from_message(msg);
        let has_images = has_inbound_image_items(msg);
        let has_files = has_inbound_file_items(msg);
        let has_unsupported = has_unsupported_media_items(msg);

        // Handle slash commands when there are no media attachments
        if !has_images && !has_files {
            match parse_weixin_command(&raw_text) {
                WeixinInboundCommand::NewSession { initial_prompt } => {
                    {
                        let mut guard = self.state.write().await;
                        guard.active_session_id = None;
                        let _ = self.persist_state(&guard).await;
                    }
                    self.emit_status_changed().await;
                    match initial_prompt {
                        None => {
                            let _ = self
                                .deliver_text_with_client(
                                    client,
                                    &incoming_peer,
                                    &incoming_ctx_token,
                                    "已开启新的微信对话会话，直接发消息即可开始。",
                                    false,
                                )
                                .await;
                            return;
                        }
                        Some(prompt) => {
                            self.execute_chat_turn(
                                client,
                                &incoming_peer,
                                &incoming_ctx_token,
                                prompt,
                                Vec::new(),
                            )
                            .await;
                            return;
                        }
                    }
                }
                WeixinInboundCommand::SwitchAssistant { target } => {
                    let reply = self.handle_switch_command(target.as_deref()).await;
                    let _ = self
                        .deliver_text_with_client(
                            client,
                            &incoming_peer,
                            &incoming_ctx_token,
                            &reply,
                            false,
                        )
                        .await;
                    return;
                }
                WeixinInboundCommand::Chat(_) => {}
            }
        }

        // 4. Download optional inbound images / files
        let mut image_contexts: Vec<Value> = Vec::new();
        let mut attachment_notes: Vec<String> = Vec::new();

        if has_images {
            match client.download_inbound_images(msg).await {
                Ok((images, skipped)) => {
                    for (idx, img) in images.into_iter().enumerate() {
                        let data_url =
                            format!("data:{};base64,{}", img.mime_type, B64.encode(&img.bytes));
                        image_contexts.push(build_inbound_image_context(
                            format!("weixin_img_{}_{}", now_unix_ms(), idx + 1),
                            img.mime_type,
                            &img.name,
                            data_url,
                        ));
                    }
                    if skipped > 0 {
                        attachment_notes.push(format!("（另有 {skipped} 张图片超出单条上限已忽略）"));
                    }
                }
                Err(err) => {
                    let _ = self
                        .deliver_text_with_client(
                            client,
                            &incoming_peer,
                            &incoming_ctx_token,
                            &format!("图片下载失败：{err}"),
                            false,
                        )
                        .await;
                    return;
                }
            }
        }

        if has_files {
            match client.download_inbound_files(msg).await {
                Ok(files) => {
                    if let Err(err) = fs::create_dir_all(&self.inbound_media_dir) {
                        warn!("weixin_bridge: failed creating inbound media dir: {err}");
                    }
                    for file in files {
                        let safe = sanitize_inbound_filename(&file.name);
                        let unique = format!("{}_{}", now_unix_ms(), safe);
                        let saved_path = self.inbound_media_dir.join(unique);
                        if fs::write(&saved_path, &file.bytes).is_ok() {
                            attachment_notes.push(format!(
                                "[微信附件已保存: {} ({} 字节)]",
                                saved_path.display(),
                                file.bytes.len()
                            ));
                        }
                    }
                }
                Err(err) => {
                    let _ = self
                        .deliver_text_with_client(
                            client,
                            &incoming_peer,
                            &incoming_ctx_token,
                            &format!("文件下载失败：{err}"),
                            false,
                        )
                        .await;
                    return;
                }
            }
        }

        let mut prompt = raw_text.trim().to_string();
        if !attachment_notes.is_empty() {
            if !prompt.is_empty() {
                prompt.push_str("\n\n");
            }
            prompt.push_str(&attachment_notes.join("\n"));
        }

        if prompt.is_empty() && image_contexts.is_empty() {
            if has_unsupported {
                let _ = self
                    .deliver_text_with_client(
                        client,
                        &incoming_peer,
                        &incoming_ctx_token,
                        "暂不支持未转文字的语音消息，请发送文字、图片或文件。",
                        false,
                    )
                    .await;
            }
            return;
        }
        if prompt.is_empty() && !image_contexts.is_empty() {
            prompt = "请查看这张图片并回复我。".to_string();
        }

        self.execute_chat_turn(client, &incoming_peer, &incoming_ctx_token, prompt, image_contexts)
            .await;
    }

    async fn handle_switch_command(&self, target: Option<&str>) -> String {
        let assistants = self.workspace_store.get_assistant_workspaces().await;
        if assistants.is_empty() {
            return "当前没有可切换的助理工作区。".to_string();
        }
        let Some(target) = target.map(str::trim).filter(|s| !s.is_empty()) else {
            let current_id = {
                let guard = self.state.read().await;
                guard
                    .active_assistant_id
                    .clone()
                    .or_else(|| guard.default_assistant_id.clone())
            };
            let list: Vec<String> = assistants
                .iter()
                .map(|ws| {
                    let aid = ws.assistant_id.as_deref().unwrap_or(&ws.id);
                    let marker = if current_id.as_deref() == Some(aid)
                        || current_id.as_deref() == Some(ws.id.as_str())
                    {
                        "（当前）"
                    } else {
                        ""
                    };
                    format!("- {}{marker}", ws.name)
                })
                .collect();
            return format!(
                "当前可用助理：\n{}\n\n发送「/switch 助理名」即可切换。",
                list.join("\n")
            );
        };

        let Some(matched) = find_matching_assistant(&assistants, target) else {
            let names: Vec<String> = assistants.iter().map(|ws| ws.name.clone()).collect();
            return format!(
                "未找到名为「{target}」的助理。可用助理：{}",
                names.join("、")
            );
        };

        let chosen_id = matched
            .assistant_id
            .clone()
            .unwrap_or_else(|| matched.id.clone());
        {
            let mut guard = self.state.write().await;
            guard.active_assistant_id = Some(chosen_id);
            guard.active_session_id = None;
            let _ = self.persist_state(&guard).await;
        }
        self.emit_status_changed().await;
        format!("已切换当前对话助理为「{}」，并开启新会话。", matched.name)
    }

    async fn resolve_target_assistant(&self) -> Option<WorkspaceInfoDto> {
        let assistants = self.workspace_store.get_assistant_workspaces().await;
        if assistants.is_empty() {
            return None;
        }
        let preferred = {
            let guard = self.state.read().await;
            guard
                .active_assistant_id
                .clone()
                .or_else(|| guard.default_assistant_id.clone())
        };
        if let Some(sel) = preferred.as_deref() {
            if let Some(found) = find_matching_assistant(&assistants, sel) {
                return Some(found.clone());
            }
        }
        assistants.into_iter().next()
    }

    async fn execute_chat_turn(
        &self,
        client: &Arc<WeixinProviderClient>,
        peer: &str,
        ctx_token: &str,
        prompt: String,
        image_contexts: Vec<Value>,
    ) {
        let Some(router) = self.router.get() else {
            let _ = self
                .deliver_text_with_client(
                    client,
                    peer,
                    ctx_token,
                    "Flint 后台路由尚未就绪，请稍后再试。",
                    false,
                )
                .await;
            return;
        };
        let Some(events) = self.events.read().await.clone() else {
            let _ = self
                .deliver_text_with_client(
                    client,
                    peer,
                    ctx_token,
                    "Flint 事件总线尚未就绪，请稍后再试。",
                    false,
                )
                .await;
            return;
        };

        let typing = client.start_typing(peer.to_string(), Some(ctx_token.to_string()));
        let assistant_ws = self.resolve_target_assistant().await;
        let assistant_id = assistant_ws
            .as_ref()
            .and_then(|ws| ws.assistant_id.clone().or_else(|| Some(ws.id.clone())))
            .unwrap_or_else(|| "assistant-default".to_string());

        // Ensure or create active session
        let session_id = {
            let existing = self.state.read().await.active_session_id.clone();
            match existing {
                Some(id) if !id.trim().is_empty() => id,
                _ => {
                    let mut create_req = json!({
                        "sessionName": format!("微信: {}", prompt.chars().take(28).collect::<String>()),
                        "agentType": "agentic",
                        "source": "weixin",
                    });
                    if let Some(ref ws) = assistant_ws {
                        create_req["workspaceId"] = Value::String(ws.id.clone());
                        create_req["workspacePath"] = Value::String(ws.root_path.clone());
                    }
                    let resp = router
                        .dispatch("create_session", json!({ "request": create_req }), events.clone())
                        .await;
                    let created_id = resp
                        .result
                        .as_ref()
                        .and_then(|v| {
                            v.get("sessionId")
                                .or_else(|| v.get("session_id"))
                                .and_then(Value::as_str)
                        })
                        .map(str::to_string);
                    match created_id {
                        Some(id) => {
                            let mut guard = self.state.write().await;
                            guard.active_session_id = Some(id.clone());
                            let _ = self.persist_state(&guard).await;
                            id
                        }
                        None => {
                            typing.stop().await;
                            let err_msg = resp
                                .error
                                .map(|e| e.message)
                                .unwrap_or_else(|| "无法创建对话会话".to_string());
                            let _ = self
                                .deliver_text_with_client(
                                    client,
                                    peer,
                                    ctx_token,
                                    &format!("创建微信会话失败：{err_msg}"),
                                    false,
                                )
                                .await;
                            return;
                        }
                    }
                }
            }
        };

        let turn_id = format!("wx_turn_{}", uuid::Uuid::new_v4().simple());
        let mut rx = events.subscribe();

        let dispatch_resp = if is_acp_turn(&session_id, assistant_ws.as_ref()) {
            let client_id = resolve_acp_client_id(assistant_ws.as_ref())
                .unwrap_or_else(|| "antigravity".to_string());

            let mut acp_req = json!({
                "clientId": client_id,
                "sessionId": session_id,
                "turnId": turn_id,
                "userInput": prompt,
                "assistantId": assistant_id,
            });
            if !image_contexts.is_empty() {
                acp_req["imageContexts"] = Value::Array(image_contexts);
            }
            if let Some(ref ws) = assistant_ws {
                acp_req["workspaceId"] = Value::String(ws.id.clone());
                acp_req["workspacePath"] = Value::String(ws.root_path.clone());
            }
            router
                .dispatch("start_acp_dialog_turn", json!({ "request": acp_req }), events.clone())
                .await
        } else {
            let mut turn_req = json!({
                "sessionId": session_id,
                "turnId": turn_id,
                "userInput": prompt,
                "assistantId": assistant_id,
                "isAssistantWorkspace": true,
            });
            if !image_contexts.is_empty() {
                turn_req["imageContexts"] = Value::Array(image_contexts);
            }
            if let Some(ref ws) = assistant_ws {
                turn_req["workspaceId"] = Value::String(ws.id.clone());
                turn_req["workspacePath"] = Value::String(ws.root_path.clone());
            }
            router
                .dispatch("start_dialog_turn", json!({ "request": turn_req }), events.clone())
                .await
        };

        if let Some(err) = dispatch_resp.error {
            typing.stop().await;
            let _ = self
                .deliver_text_with_client(
                    client,
                    peer,
                    ctx_token,
                    &format!("助理启动失败：{}", err.message),
                    false,
                )
                .await;
            return;
        }

        // Collect assistant text chunks until turn closes
        let mut reply_buf = String::new();
        let mut failure_reason: Option<String> = None;
        let deadline = tokio::time::Instant::now() + INBOUND_TURN_TIMEOUT;

        loop {
            let now = tokio::time::Instant::now();
            if now >= deadline {
                failure_reason = Some("助理响应超时，请稍后重试。".to_string());
                break;
            }
            let wait = (deadline - now).min(Duration::from_secs(5));
            match tokio::time::timeout(wait, rx.recv()).await {
                Ok(Ok(env)) => {
                    let evt_session = env
                        .payload
                        .get("sessionId")
                        .or_else(|| env.payload.get("session_id"))
                        .and_then(Value::as_str);
                    if evt_session != Some(session_id.as_str()) {
                        continue;
                    }
                    let evt_turn = env
                        .payload
                        .get("turnId")
                        .or_else(|| env.payload.get("turn_id"))
                        .or_else(|| env.payload.get("dialogTurnId"))
                        .and_then(Value::as_str);
                    if let Some(tid) = evt_turn {
                        if !tid.is_empty() && tid != turn_id {
                            continue;
                        }
                    }

                    match env.event.as_str() {
                        "agentic://text-chunk" => {
                            if !should_include_weixin_text_chunk(&env.payload) {
                                continue;
                            }
                            if let Some(delta) = env
                                .payload
                                .get("text")
                                .or_else(|| env.payload.get("delta"))
                                .or_else(|| env.payload.get("chunk"))
                                .or_else(|| env.payload.get("content"))
                                .and_then(Value::as_str)
                            {
                                reply_buf.push_str(delta);
                            }
                        }
                        "agentic://dialog-turn-completed" => {
                            if reply_buf.trim().is_empty() {
                                if let Some(final_text) = env
                                    .payload
                                    .get("finalText")
                                    .or_else(|| env.payload.get("response"))
                                    .or_else(|| env.payload.get("text"))
                                    .and_then(Value::as_str)
                                {
                                    reply_buf.push_str(final_text);
                                }
                            }
                            break;
                        }
                        "agentic://dialog-turn-failed" => {
                            let msg = env
                                .payload
                                .get("error")
                                .or_else(|| env.payload.get("message"))
                                .and_then(Value::as_str)
                                .unwrap_or("执行失败");
                            failure_reason = Some(format!("助理执行失败：{msg}"));
                            break;
                        }
                        "agentic://dialog-turn-cancelled" => {
                            if reply_buf.trim().is_empty() {
                                failure_reason = Some("本次对话已取消。".to_string());
                            }
                            break;
                        }
                        _ => {}
                    }
                }
                Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => continue,
                Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) => break,
                Err(_) => continue,
            }
        }

        typing.stop().await;

        let final_reply = if !reply_buf.trim().is_empty() {
            reply_buf
        } else if let Some(err_text) = failure_reason {
            err_text
        } else {
            "（助理已完成处理，但未返回文本内容）".to_string()
        };

        if let Err(err) = self
            .deliver_text_with_client(client, peer, ctx_token, &final_reply, true)
            .await
        {
            warn!("weixin_bridge: failed sending reply to owner: {err}");
        }
    }

    // ========================================================================
    // Outbound Delivery & Quota Enforcement (shared by replies + MCP tools)
    // ========================================================================

    async fn active_client_for_send(&self) -> Result<Arc<WeixinProviderClient>, String> {
        {
            let guard = self.active_loop.lock().await;
            if let Some(active) = guard.as_ref() {
                return Ok(Arc::clone(&active.client));
            }
        }
        let cred = self
            .state
            .read()
            .await
            .credentials
            .clone()
            .ok_or_else(|| "微信尚未扫码连接，请先在「设置 -> 远程设备」中完成微信扫码连接。".to_string())?;
        Ok(Arc::new(WeixinProviderClient::new(cred)))
    }

    async fn deliver_text_with_client(
        &self,
        client: &WeixinProviderClient,
        peer: &str,
        ctx_token: &str,
        raw_text: &str,
        queue_on_exhausted: bool,
    ) -> Result<u32, String> {
        let _outbound = self.outbound_lock.lock().await;
        self.deliver_text_with_client_locked(client, peer, ctx_token, raw_text, queue_on_exhausted)
            .await
    }

    async fn deliver_text_with_client_locked(
        &self,
        client: &WeixinProviderClient,
        peer: &str,
        ctx_token: &str,
        raw_text: &str,
        queue_on_exhausted: bool,
    ) -> Result<u32, String> {
        let cleaned = sanitize_text_for_weixin(raw_text);
        if cleaned.trim().is_empty() {
            return Err("发送内容不能为空".to_string());
        }
        let chunks = chunk_text_for_weixin(&cleaned);
        let cost = chunks.len() as u32;

        // Pre-flight quota check
        {
            let mut guard = self.state.write().await;
            if !guard.quota.can_send(cost) {
                let remaining = guard.quota.remaining();
                if queue_on_exhausted {
                    enqueue_pending_outbound(&mut guard.pending_outbound, &cleaned, now_unix_ms());
                    let _ = self.persist_state(&guard).await;
                }
                drop(guard);
                self.emit_status_changed().await;
                return Err(format!(
                    "微信主动推送额度已耗尽（剩余 {remaining} 条，本次需要 {cost} 条）。消息已加入补发队列，在微信里随便回一条消息即可刷新 9 条推送额度并自动补发。"
                ));
            }
        }

        match client.send_text_chunks(peer, ctx_token, &cleaned).await {
            Ok(()) => {
                let remaining = {
                    let mut guard = self.state.write().await;
                    let _ = guard.quota.try_consume(cost, now_unix_ms());
                    let rem = guard.quota.remaining();
                    let _ = self.persist_state(&guard).await;
                    rem
                };
                self.emit_status_changed().await;
                Ok(remaining)
            }
            Err(err) => {
                let tripped = WeixinProviderClient::is_quota_exhausted_error(&err);
                let session_expired = WeixinProviderClient::is_session_expired_error(&err);
                {
                    let mut guard = self.state.write().await;
                    if let Some(undelivered) = err.downcast_ref::<WeixinUndeliveredText>() {
                        if undelivered.delivered_chunks > 0 {
                            let _ = guard
                                .quota
                                .try_consume(undelivered.delivered_chunks as u32, now_unix_ms());
                        }
                        if undelivered.quota_exhausted {
                            guard.quota.record_ret_minus_2();
                        }
                        if queue_on_exhausted && (undelivered.quota_exhausted || undelivered.retryable)
                        {
                            enqueue_pending_outbound(
                                &mut guard.pending_outbound,
                                &undelivered.remaining_text(),
                                now_unix_ms(),
                            );
                        }
                    } else if tripped {
                        guard.quota.record_ret_minus_2();
                        if queue_on_exhausted {
                            enqueue_pending_outbound(
                                &mut guard.pending_outbound,
                                &cleaned,
                                now_unix_ms(),
                            );
                        }
                    }
                    let _ = self.persist_state(&guard).await;
                }
                if session_expired {
                    *self.last_error.write().await =
                        Some("微信登录态已失效（-14），请重新扫码连接".to_string());
                }
                self.emit_status_changed().await;

                if tripped {
                    Err("微信主动推送触发平台限额熔断（ret=-2），已标记额度耗尽并将消息加入补发队列；在微信里随便回一条消息即可刷新 9 条推送额度。".to_string())
                } else if session_expired {
                    Err("微信登录态已失效（-14），请在设置中重新扫码连接。".to_string())
                } else {
                    Err(format!("发送微信消息失败：{err}"))
                }
            }
        }
    }

    /// Proactive text send invoked by the `wechat_send_message` assistant tool.
    pub async fn send_proactive_text(&self, text: &str) -> Result<Value, String> {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Err("消息内容 text 不能为空".to_string());
        }
        let (peer, ctx_token) = {
            let guard = self.state.read().await;
            if guard.credentials.is_none() {
                return Err("微信尚未扫码连接，请先在设置页点击「微信扫码连接」。".to_string());
            }
            if !guard.proactive_push_enabled {
                return Err("用户已在设置中关闭「微信主动推送」总开关，本次未发送。".to_string());
            }
            let Some(peer) = guard.owner_peer_id.clone() else {
                return Err("微信虽已扫码但尚未收到用户首条消息，请先在微信给机器人发任意一条消息完成单主绑定与激活。".to_string());
            };
            let Some(token) = guard.owner_context_token.clone() else {
                return Err("缺少有效的微信会话上下文 token，请先在微信发送一条消息激活。".to_string());
            };
            (peer, token)
        };

        let client = self.active_client_for_send().await?;
        let remaining = self
            .deliver_text_with_client(&client, &peer, &ctx_token, trimmed, true)
            .await?;

        Ok(json!({
            "sent": true,
            "quotaRemaining": remaining,
            "quotaMax": WEIXIN_PROACTIVE_QUOTA_MAX,
            "message": format!("已发送至用户微信（剩余主动推送额度 {remaining}/{WEIXIN_PROACTIVE_QUOTA_MAX} 条）。")
        }))
    }

    /// Proactive file/image/PDF send invoked by the `wechat_send_file` assistant tool.
    pub async fn send_proactive_file(
        &self,
        raw_path: &str,
        caption: Option<&str>,
        workspace_root: Option<&Path>,
    ) -> Result<Value, String> {
        // 1. Validate local file existence, safety & 30 MiB size cap first
        let canonical = resolve_local_send_path(
            raw_path,
            workspace_root,
            Some(&self.state_path),
            Some(&self.weixin_dir),
        )?;
        let metadata = tokio::fs::metadata(&canonical)
            .await
            .map_err(|err| format!("读取文件信息失败：{err}"))?;
        if metadata.len() == 0 {
            return Err(format!("文件内容为空，无法发送：{}", canonical.display()));
        }
        if metadata.len() > MAX_WEIXIN_FILE_BYTES {
            return Err(format!(
                "文件体积为 {:.2} MiB，超过微信 30 MiB 单文件发送限制。",
                metadata.len() as f64 / (1024.0 * 1024.0)
            ));
        }

        let cleaned_caption = caption
            .map(sanitize_text_for_weixin)
            .filter(|s| !s.trim().is_empty());
        let caption_cost = cleaned_caption
            .as_deref()
            .map(|c| weixin_reply_count(c) as u32)
            .unwrap_or(0);
        let total_cost = 1 + caption_cost;

        let _outbound = self.outbound_lock.lock().await;

        // 2. Validate binding, proactive toggle & quota
        let (peer, ctx_token) = {
            let guard = self.state.read().await;
            if guard.credentials.is_none() {
                return Err("微信尚未扫码连接，请先在设置页点击「微信扫码连接」。".to_string());
            }
            if !guard.proactive_push_enabled {
                return Err("用户已在设置中关闭「微信主动推送」总开关，本次未发送文件。".to_string());
            }
            let Some(peer) = guard.owner_peer_id.clone() else {
                return Err("微信尚未收到用户首条消息，请先在微信发任意一条消息完成绑定与激活。".to_string());
            };
            let Some(token) = guard.owner_context_token.clone() else {
                return Err("缺少有效的微信会话上下文 token，请先在微信发送一条消息激活。".to_string());
            };
            if !guard.quota.can_send(total_cost) {
                return Err(format!(
                    "微信主动推送额度不足（剩余 {} 条，发送文件及附言需要 {} 条）。请在微信里随便回一条消息刷新 9 条推送额度后再试。",
                    guard.quota.remaining(),
                    total_cost
                ));
            }
            (peer, token)
        };

        let bytes = tokio::fs::read(&canonical)
            .await
            .map_err(|err| format!("读取文件内容失败：{err}"))?;
        let file_name = canonical
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file.bin")
            .to_string();
        let mime_type = detect_mime_for_path(&canonical).to_string();
        let file_size = bytes.len() as u64;

        let client = self.active_client_for_send().await?;
        let send_res = client
            .send_file_content_to_peer(
                &peer,
                &ctx_token,
                WeixinFileContent {
                    name: file_name.clone(),
                    mime_type: mime_type.clone(),
                    bytes,
                },
            )
            .await;

        if let Err(err) = send_res {
            if WeixinProviderClient::is_quota_exhausted_error(&err) {
                let mut guard = self.state.write().await;
                guard.quota.record_ret_minus_2();
                let _ = self.persist_state(&guard).await;
                drop(guard);
                self.emit_status_changed().await;
                return Err("发送文件触发微信主动推送限额熔断（ret=-2），请在微信里随便回一条消息刷新 9 条推送额度后重试。".to_string());
            }
            if WeixinProviderClient::is_session_expired_error(&err) {
                *self.last_error.write().await =
                    Some("微信登录态已失效（-14），请重新扫码连接".to_string());
                self.emit_status_changed().await;
                return Err("微信登录态已失效（-14），请在设置中重新扫码连接。".to_string());
            }
            return Err(format!("微信文件发送失败：{err}"));
        }

        // Deduct 1 slot for the file
        let mut remaining = {
            let mut guard = self.state.write().await;
            let _ = guard.quota.try_consume(1, now_unix_ms());
            let rem = guard.quota.remaining();
            let _ = self.persist_state(&guard).await;
            rem
        };

        // Optionally send caption (already holding `outbound_lock`)
        let mut caption_sent = false;
        let mut caption_warning: Option<String> = None;
        if let Some(cap) = cleaned_caption {
            match self
                .deliver_text_with_client_locked(&client, &peer, &ctx_token, &cap, true)
                .await
            {
                Ok(rem) => {
                    remaining = rem;
                    caption_sent = true;
                }
                Err(err) => {
                    caption_warning = Some(err);
                }
            }
        } else {
            self.emit_status_changed().await;
        }

        Ok(json!({
            "sent": true,
            "fileName": file_name,
            "mimeType": mime_type,
            "bytes": file_size,
            "captionSent": caption_sent,
            "captionWarning": caption_warning,
            "quotaRemaining": remaining,
            "quotaMax": WEIXIN_PROACTIVE_QUOTA_MAX,
        }))
    }
}

// ============================================================================
// Daemon JSON-RPC Command Registration
// ============================================================================

fn serialize_resp<T: Serialize>(value: T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|err| format!("Failed to serialize weixin response: {err}"))
}

fn extract_str<'a>(req: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| req.get(*k).and_then(Value::as_str))
}

fn extract_bool(req: &Value, keys: &[&str]) -> Option<bool> {
    keys.iter()
        .find_map(|k| req.get(*k).and_then(Value::as_bool))
}

pub fn register_weixin_bridge_commands(
    router: &mut DaemonRouter,
    bridge: Arc<DaemonWeixinBridge>,
) {
    // 1. weixin_qr_start (+ legacy alias remote_connect_weixin_qr_start)
    for cmd in ["weixin_qr_start", "remote_connect_weixin_qr_start"] {
        let bridge = Arc::clone(&bridge);
        router.register(cmd, move |params, _events| {
            let bridge = Arc::clone(&bridge);
            async move {
                let req = unwrap_request(&params);
                let base_url = extract_str(req, &["base_url", "baseUrl"]).map(str::to_string);
                serialize_resp(bridge.qr_start(base_url).await?)
            }
        });
    }

    // 2. weixin_qr_poll (+ legacy alias remote_connect_weixin_qr_poll)
    for cmd in ["weixin_qr_poll", "remote_connect_weixin_qr_poll"] {
        let bridge = Arc::clone(&bridge);
        router.register(cmd, move |params, _events| {
            let bridge = Arc::clone(&bridge);
            async move {
                let req = unwrap_request(&params);
                let session_key = extract_str(req, &["session_key", "sessionKey"])
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "Missing 'session_key' parameter".to_string())?
                    .to_string();
                let base_url = extract_str(req, &["base_url", "baseUrl"]).map(str::to_string);
                let verify_code =
                    extract_str(req, &["verify_code", "verifyCode"]).map(str::to_string);
                serialize_resp(bridge.qr_poll(&session_key, base_url, verify_code).await?)
            }
        });
    }

    // 3. weixin_start
    {
        let bridge = Arc::clone(&bridge);
        router.register("weixin_start", move |params, _events| {
            let bridge = Arc::clone(&bridge);
            async move {
                let req = unwrap_request(&params);
                let new_cred = match (
                    extract_str(req, &["ilink_token", "ilinkToken", "weixin_ilink_token"])
                        .map(str::trim)
                        .filter(|s| !s.is_empty()),
                    extract_str(
                        req,
                        &["bot_account_id", "botAccountId", "weixin_bot_account_id"],
                    )
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
                ) {
                    (Some(token), Some(account)) => Some(WeixinConfig {
                        ilink_token: token.to_string(),
                        base_url: extract_str(req, &["base_url", "baseUrl", "weixin_base_url"])
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or(DEFAULT_BASE_URL)
                            .to_string(),
                        bot_account_id: account.to_string(),
                    }),
                    _ => None,
                };
                serialize_resp(bridge.start(new_cred).await?)
            }
        });
    }

    // 4. weixin_stop
    {
        let bridge = Arc::clone(&bridge);
        router.register("weixin_stop", move |params, _events| {
            let bridge = Arc::clone(&bridge);
            async move {
                let req = unwrap_request(&params);
                let clear = extract_bool(req, &["clear_credentials", "clearCredentials", "forget"])
                    .unwrap_or(false);
                serialize_resp(bridge.stop(clear).await?)
            }
        });
    }

    // 5. weixin_status
    {
        let bridge = Arc::clone(&bridge);
        router.register("weixin_status", move |_params, _events| {
            let bridge = Arc::clone(&bridge);
            async move { serialize_resp(bridge.status().await) }
        });
    }

    // 6. weixin_update_config
    {
        let bridge = Arc::clone(&bridge);
        router.register("weixin_update_config", move |params, _events| {
            let bridge = Arc::clone(&bridge);
            async move {
                let req = unwrap_request(&params);
                let default_assistant_id = if req.get("default_assistant_id").is_some()
                    || req.get("defaultAssistantId").is_some()
                {
                    let val = req
                        .get("default_assistant_id")
                        .or_else(|| req.get("defaultAssistantId"));
                    match val {
                        Some(Value::Null) => Some(None),
                        Some(Value::String(s)) => Some(Some(s.clone())),
                        _ => None,
                    }
                } else {
                    None
                };
                let proactive_push_enabled =
                    extract_bool(req, &["proactive_push_enabled", "proactivePushEnabled"]);
                serialize_resp(
                    bridge
                        .update_config(default_assistant_id, proactive_push_enabled)
                        .await?,
                )
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::FlintStorageRoots;
    use tempfile::TempDir;

    fn make_test_bridge() -> (TempDir, Arc<DaemonWeixinBridge>) {
        let dir = TempDir::new().unwrap();
        let roots = FlintStorageRoots::from_user_root(dir.path().to_path_buf());
        let workspace_store = Arc::new(WorkspaceStore::with_roots(roots.clone()));
        let session_store = Arc::new(SessionStore::with_roots(
            roots.clone(),
            Some(Arc::clone(&workspace_store)),
        ));
        let bridge = Arc::new(DaemonWeixinBridge::with_roots(
            &roots,
            workspace_store,
            session_store,
        ));
        (dir, bridge)
    }

    #[test]
    fn single_owner_isolation_locks_first_peer_and_rejects_strangers() {
        let mut owner: Option<String> = None;
        assert_eq!(
            evaluate_single_owner_peer(&mut owner, "wx_owner_001"),
            PeerAuthDecision::BoundNewOwner
        );
        assert_eq!(owner.as_deref(), Some("wx_owner_001"));
        assert_eq!(
            evaluate_single_owner_peer(&mut owner, "wx_owner_001"),
            PeerAuthDecision::AuthorizedOwner
        );
        assert_eq!(
            evaluate_single_owner_peer(&mut owner, "wx_stranger_999"),
            PeerAuthDecision::RejectedStranger
        );
        // Owner remains intact
        assert_eq!(owner.as_deref(), Some("wx_owner_001"));
    }

    #[test]
    fn parse_weixin_commands_handles_new_switch_and_chat() {
        assert_eq!(
            parse_weixin_command("/new"),
            WeixinInboundCommand::NewSession {
                initial_prompt: None
            }
        );
        assert_eq!(
            parse_weixin_command("  /NEW   帮我总结一下今天的进展 "),
            WeixinInboundCommand::NewSession {
                initial_prompt: Some("帮我总结一下今天的进展".to_string())
            }
        );
        assert_eq!(
            parse_weixin_command("/switch"),
            WeixinInboundCommand::SwitchAssistant { target: None }
        );
        assert_eq!(
            parse_weixin_command("/switch  小熊助理 "),
            WeixinInboundCommand::SwitchAssistant {
                target: Some("小熊助理".to_string())
            }
        );
        assert_eq!(
            parse_weixin_command("普通消息 hello"),
            WeixinInboundCommand::Chat("普通消息 hello".to_string())
        );
    }

    #[test]
    fn outbound_queue_enforces_bounds_and_coalesces_cleanly() {
        let mut queue = Vec::new();
        for i in 0..(MAX_PENDING_OUTBOUND_ITEMS + 5) {
            assert!(enqueue_pending_outbound(
                &mut queue,
                &format!("notice-{i}"),
                1000 + i as i64
            ));
        }
        assert_eq!(queue.len(), MAX_PENDING_OUTBOUND_ITEMS);
        assert_eq!(queue[0].text, "notice-5");

        let digest = coalesce_pending_outbound(&queue).unwrap();
        assert!(digest.contains("此前待发送的 20 条通知"));
        assert!(digest.contains("1. notice-5"));
        assert!(digest.contains("20. notice-24"));
    }

    #[tokio::test]
    async fn rpc_status_and_config_persist_without_exposing_secret_tokens() {
        let (_dir, bridge) = make_test_bridge();
        {
            let mut guard = bridge.state.write().await;
            guard.credentials = Some(WeixinConfig {
                ilink_token: "super-secret-ilink-token".to_string(),
                base_url: DEFAULT_BASE_URL.to_string(),
                bot_account_id: "bot_acc_1".to_string(),
            });
            guard.owner_peer_id = Some("wx_owner_abcdef1234".to_string());
            guard.quota.on_inbound_message(12_345);
            bridge.persist_state(&guard).await.unwrap();
        }

        let mut router = DaemonRouter::new();
        register_weixin_bridge_commands(&mut router, Arc::clone(&bridge));
        let events = DaemonEventBus::new(16);

        let status_val = router
            .dispatch("weixin_status", json!({}), events.clone())
            .await
            .result
            .unwrap();
        let dumped = serde_json::to_string(&status_val).unwrap();
        assert!(!dumped.contains("super-secret-ilink-token"));
        assert_eq!(status_val["has_credentials"], true);
        assert_eq!(status_val["owner_bound"], true);
        assert_eq!(status_val["owner_peer_hint"], "wx_***1234");
        assert_eq!(status_val["quota_remaining"], 9);
        assert_eq!(status_val["proactive_push_enabled"], true);

        let updated = router
            .dispatch(
                "weixin_update_config",
                json!({
                    "request": {
                        "default_assistant_id": "assistant-chief",
                        "proactive_push_enabled": false
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(updated["default_assistant_id"], "assistant-chief");
        assert_eq!(updated["proactive_push_enabled"], false);

        // Persisted JSON file exists under ~/.flint/weixin_bot.json (test product_home_dir)
        assert!(bridge.state_path().exists());
        let reloaded = load_persisted_state(bridge.state_path());
        assert_eq!(
            reloaded.default_assistant_id.as_deref(),
            Some("assistant-chief")
        );
        assert!(!reloaded.proactive_push_enabled);

        // Stop with clear_credentials wipes credentials and owner binding
        let stopped = router
            .dispatch(
                "weixin_stop",
                json!({ "request": { "clear_credentials": true } }),
                events,
            )
            .await
            .result
            .unwrap();
        assert_eq!(stopped["has_credentials"], false);
        assert_eq!(stopped["owner_bound"], false);
        assert_eq!(stopped["quota_remaining"], 0);
    }

    #[tokio::test]
    async fn proactive_tools_enforce_binding_toggle_quota_and_file_limits() {
        let (dir, bridge) = make_test_bridge();

        // 1. Unbound fails loudly
        let err = bridge.send_proactive_text("hello").await.unwrap_err();
        assert!(err.contains("尚未扫码连接"));

        // 2. Proactive push disabled fails loudly
        {
            let mut guard = bridge.state.write().await;
            guard.credentials = Some(WeixinConfig {
                ilink_token: "tok".to_string(),
                base_url: "http://127.0.0.1:9".to_string(),
                bot_account_id: "bot1".to_string(),
            });
            guard.owner_peer_id = Some("wx_owner".to_string());
            guard.owner_context_token = Some("ctx_tok".to_string());
            guard.proactive_push_enabled = false;
        }
        let err = bridge.send_proactive_text("hello").await.unwrap_err();
        assert!(err.contains("关闭"));

        // 3. Quota exhausted queues the message and returns clear explanation
        {
            let mut guard = bridge.state.write().await;
            guard.proactive_push_enabled = true;
            guard.quota = WeixinPushQuotaLedger::new_unprimed();
        }
        let err = bridge
            .send_proactive_text("任务已完成！")
            .await
            .unwrap_err();
        assert!(err.contains("额度已耗尽"));
        assert_eq!(bridge.state.read().await.pending_outbound.len(), 1);

        // 4. File checks reject missing files and path traversal
        let err = bridge
            .send_proactive_file("../secret.txt", None, Some(dir.path()))
            .await
            .unwrap_err();
        assert!(err.contains(".."));

        let missing = dir.path().join("does-not-exist.pdf");
        let err = bridge
            .send_proactive_file(&missing.to_string_lossy(), None, None)
            .await
            .unwrap_err();
        assert!(err.contains("不存在"));

        // 5. Sensitive credential/state files are blocked even with absolute paths
        bridge
            .persist_state(&bridge.state.read().await.clone())
            .await
            .unwrap();
        let err = bridge
            .send_proactive_file(&bridge.state_path().to_string_lossy(), None, None)
            .await
            .unwrap_err();
        assert!(err.contains("安全"));

        let ssh_dir = dir.path().join(".ssh");
        fs::create_dir_all(&ssh_dir).unwrap();
        let id_rsa = ssh_dir.join("id_rsa");
        fs::write(&id_rsa, "dummy-key").unwrap();
        let err = bridge
            .send_proactive_file(&id_rsa.to_string_lossy(), None, None)
            .await
            .unwrap_err();
        assert!(err.contains("安全"));

        let dotenv = dir.path().join(".env");
        fs::write(&dotenv, "SECRET=1").unwrap();
        let err = bridge
            .send_proactive_file(&dotenv.to_string_lossy(), None, None)
            .await
            .unwrap_err();
        assert!(err.contains("安全"));
        let dotenv_example = dir.path().join(".env.example");
        fs::write(&dotenv_example, "KEY=placeholder").unwrap();
        assert!(resolve_local_send_path(
            &dotenv_example.to_string_lossy(),
            None,
            Some(bridge.state_path()),
            Some(&bridge.weixin_dir),
        )
        .is_ok());
    }

    #[test]
    fn inbound_image_context_matches_acp_image_context_data_schema() {
        let payload = build_inbound_image_context(
            "wx_img_1".to_string(),
            "image/png",
            "shot.png",
            "data:image/png;base64,AAAA".to_string(),
        );
        let parsed: openbitfun_core::service::host_bridges::ImageContextData =
            serde_json::from_value(payload).expect("must deserialize into ImageContextData");
        assert_eq!(parsed.id, "wx_img_1");
        assert_eq!(parsed.mime_type, "image/png");
        assert_eq!(parsed.data_url.as_deref(), Some("data:image/png;base64,AAAA"));
        assert_eq!(
            parsed
                .metadata
                .as_ref()
                .and_then(|m| m.get("name"))
                .and_then(Value::as_str),
            Some("shot.png")
        );
    }

    #[test]
    fn thinking_text_chunks_are_filtered_for_native_and_acp_events() {
        assert!(!should_include_weixin_text_chunk(&json!({
            "text": "internal chain of thought",
            "contentType": "thinking",
            "isThinkingEnd": false
        })));
        assert!(!should_include_weixin_text_chunk(&json!({
            "text": "",
            "contentType": "thinking",
            "isThinkingEnd": true
        })));
        assert!(!should_include_weixin_text_chunk(&json!({
            "text": "secret",
            "channel": "reasoning"
        })));
        assert!(should_include_weixin_text_chunk(&json!({
            "text": "最终给小雨看的正文回复"
        })));
    }

    #[test]
    fn acp_client_id_matches_external_harness_type_without_prefix() {
        let make_ws = |kind: &str, harness: Option<&str>| WorkspaceInfoDto {
            id: "ws-1".to_string(),
            name: "测试助理".to_string(),
            root_path: "/tmp/ws-1".to_string(),
            workspace_type: "local".to_string(),
            workspace_kind: kind.to_string(),
            is_available: true,
            assistant_id: Some("a-1".to_string()),
            status: None,
            harness_type: harness.map(str::to_string),
            harness_profile_dir: None,
            harness_model_id: None,
            languages: Vec::new(),
            opened_at: "0".to_string(),
            last_accessed: "0".to_string(),
            description: None,
            tags: Vec::new(),
            statistics: None,
            identity: None,
            worktree: None,
            related_paths: Vec::new(),
            metadata: None,
            extra: serde_json::Map::new(),
        };

        let claude = make_ws("assistant", Some("claude-code"));
        assert!(is_acp_turn("acp:123", Some(&claude)));
        assert_eq!(resolve_acp_client_id(Some(&claude)).as_deref(), Some("claude-code"));

        let freehand = make_ws("assistant", Some("freehand"));
        assert_eq!(resolve_acp_client_id(Some(&freehand)).as_deref(), Some("freehand"));

        let prefixed = make_ws("assistant", Some("acp:codex"));
        assert_eq!(resolve_acp_client_id(Some(&prefixed)).as_deref(), Some("codex"));

        let builtin = make_ws("assistant", Some("builtin"));
        assert!(!is_acp_turn("sess-1", Some(&builtin)));
        assert_eq!(resolve_acp_client_id(Some(&builtin)), None);
    }

    #[tokio::test]
    async fn inbound_message_keeps_pending_outbound_when_proactive_toggle_is_off() {
        let (_dir, bridge) = make_test_bridge();
        {
            let mut guard = bridge.state.write().await;
            guard.credentials = Some(WeixinConfig {
                ilink_token: "tok".to_string(),
                base_url: "http://127.0.0.1:9".to_string(),
                bot_account_id: "bot1".to_string(),
            });
            guard.owner_peer_id = Some("wx_owner".to_string());
            guard.owner_context_token = Some("ctx_tok".to_string());
            guard.proactive_push_enabled = false;
            enqueue_pending_outbound(&mut guard.pending_outbound, "deferred notice", 1000);
        }

        let client = Arc::new(WeixinProviderClient::new(WeixinConfig {
            ilink_token: "tok".to_string(),
            base_url: "http://127.0.0.1:9".to_string(),
            bot_account_id: "bot1".to_string(),
        }));
        let msg = json!({
            "message_type": 1,
            "from_user_id": "wx_owner",
            "context_token": "ctx_new",
            "item_list": [{ "type": 1, "text_item": { "text": "hi" } }]
        });
        bridge.handle_inbound_message(&client, &msg).await;

        let guard = bridge.state.read().await;
        assert_eq!(guard.quota.remaining(), WEIXIN_PROACTIVE_QUOTA_MAX);
        assert_eq!(guard.pending_outbound.len(), 1);
        assert_eq!(guard.pending_outbound[0].text, "deferred notice");
    }

    #[test]
    fn strip_local_file_uri_prefix_handles_windows_and_percent_encoding() {
        assert_eq!(
            strip_local_file_uri_prefix("file:///C:/Users/test/my%20report.pdf"),
            "C:/Users/test/my report.pdf"
        );
        assert_eq!(
            strip_local_file_uri_prefix("file:///tmp/my%20doc.txt"),
            "/tmp/my doc.txt"
        );
    }
}

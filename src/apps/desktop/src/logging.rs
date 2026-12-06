//! Logging Configuration

use chrono::Local;
use openbitfun_core::infrastructure::get_path_manager_arc;
use serde::Serialize;
use serde_json::Value;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicU8, Ordering},
    Mutex, OnceLock, RwLock,
};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{plugin::TauriPlugin, Runtime};
use tauri_plugin_log::{fern, RotationStrategy, Target, TargetKind, TimezoneStrategy};

const SESSION_DIR_PATTERN: &str = r"^\d{8}T\d{6}$";
const MAX_LOG_SESSIONS: usize = 10;
const FLASHGREP_LOG_TARGET_PREFIX: &str = "flashgrep";
const FLOW_CHAT_LOG_FILE_NAME: &str = "flowchat.log";
const FLOW_CHAT_LOG_MAX_FILE_SIZE: u64 = 10 * 1024 * 1024;
const FLOW_CHAT_LOG_MAX_BATCH_ENTRIES: usize = 256;
const FLOW_CHAT_LOG_MAX_BATCH_BYTES: usize = 1024 * 1024;
const FLOW_CHAT_LOG_MAX_ENTRY_BYTES: usize = 32 * 1024;
const WEBVIEW_LOG_MAX_FILE_SIZE: u64 = 10 * 1024 * 1024;
const WEBVIEW_LOG_KEEP_BACKUPS: usize = 2;
const WEBVIEW_LOG_PERIODIC_SYNC_INTERVAL: Duration = Duration::from_secs(2);
pub const EARLY_STARTUP_LOG_FILE_NAME: &str = "early-startup.log";
pub const NATIVE_STARTUP_TRACE_FILE_NAME: &str = "native-startup-trace.jsonl";
static SESSION_LOG_DIR: OnceLock<PathBuf> = OnceLock::new();
static GLOBAL_LOG_ROUTER: OnceLock<&'static SwitchingLogger> = OnceLock::new();
// Default to Debug in early development for easier diagnostics
static CURRENT_LOG_LEVEL: AtomicU8 = AtomicU8::new(level_filter_to_u8(log::LevelFilter::Debug));
static FLOW_CHAT_DIAGNOSTICS_WRITE_LOCK: Mutex<()> = Mutex::new(());

struct EarlyFileLogger {
    path: PathBuf,
    file: Mutex<Option<File>>,
}

impl EarlyFileLogger {
    fn new(path: PathBuf) -> Self {
        let file = (|| {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            OpenOptions::new().create(true).append(true).open(&path)
        })();
        let file = match file {
            Ok(file) => Some(file),
            Err(error) => {
                eprintln!(
                    "Warning: Failed to open early startup log {}, falling back to stderr: {}",
                    path.display(),
                    error
                );
                None
            }
        };
        Self {
            path,
            file: Mutex::new(file),
        }
    }

    fn write_record(&self, record: &log::Record<'_>) {
        let line = format_early_log_record(record);
        let Ok(mut file_guard) = self.file.lock() else {
            eprintln!("Warning: Early startup log writer lock is poisoned");
            return;
        };
        let Some(file) = file_guard.as_mut() else {
            eprintln!("{}", line.trim_end());
            return;
        };
        if let Err(error) = file.write_all(line.as_bytes()).and_then(|_| {
            file.flush()?;
            if record.level() <= log::Level::Error {
                file.sync_data()?;
            }
            Ok(())
        }) {
            eprintln!(
                "Warning: Failed to write early startup log {}: {}",
                self.path.display(),
                error
            );
            *file_guard = None;
            eprintln!("{}", line.trim_end());
        }
    }

    fn write_handoff_boundary(&self) {
        let Ok(mut file_guard) = self.file.lock() else {
            eprintln!("Warning: Early startup log writer lock is poisoned during handoff");
            return;
        };
        let Some(file) = file_guard.as_mut() else {
            return;
        };
        let line = format!(
            "[{}][tid:{}][INFO][openbitfun_desktop::logging] Early startup logging handoff completed: runtime_backend=tauri_plugin_log\n",
            Local::now().format("%Y-%m-%dT%H:%M:%S%.3f"),
            get_thread_id()
        );
        if let Err(error) = file.write_all(line.as_bytes()).and_then(|_| {
            file.flush()?;
            file.sync_data()?;
            Ok(())
        }) {
            eprintln!(
                "Warning: Failed to finalize early startup log {}: {}",
                self.path.display(),
                error
            );
        }
    }
}

enum LogBackend {
    Early(EarlyFileLogger),
    Runtime(Box<dyn log::Log>),
}

struct SwitchingLogger {
    backend: RwLock<LogBackend>,
}

impl SwitchingLogger {
    fn new(early_logger: EarlyFileLogger) -> Self {
        Self {
            backend: RwLock::new(LogBackend::Early(early_logger)),
        }
    }

    fn install_runtime_backend(
        &self,
        runtime_logger: Box<dyn log::Log>,
    ) -> Result<PathBuf, String> {
        let mut backend = self
            .backend
            .write()
            .map_err(|_| "Global log router lock is poisoned".to_string())?;
        let early_log_path = match &*backend {
            LogBackend::Early(early_logger) => {
                early_logger.write_handoff_boundary();
                early_logger.path.clone()
            }
            LogBackend::Runtime(_) => {
                return Err("Runtime logging backend is already installed".to_string())
            }
        };
        *backend = LogBackend::Runtime(runtime_logger);
        Ok(early_log_path)
    }
}

impl log::Log for SwitchingLogger {
    fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
        self.backend
            .read()
            .map(|backend| match &*backend {
                LogBackend::Early(_) => true,
                LogBackend::Runtime(logger) => logger.enabled(metadata),
            })
            .unwrap_or(false)
    }

    fn log(&self, record: &log::Record<'_>) {
        if let Ok(backend) = self.backend.read() {
            match &*backend {
                LogBackend::Early(logger) => logger.write_record(record),
                LogBackend::Runtime(logger) => {
                    logger.log(record);
                    if record.level() <= log::Level::Error {
                        logger.flush();
                    }
                }
            }
        }
    }

    fn flush(&self) {
        if let Ok(backend) = self.backend.read() {
            match &*backend {
                LogBackend::Early(logger) => {
                    if let Ok(mut file_guard) = logger.file.lock() {
                        if let Some(file) = file_guard.as_mut() {
                            let _ = file.flush();
                        }
                    }
                }
                LogBackend::Runtime(logger) => logger.flush(),
            }
        }
    }
}

fn format_early_log_record(record: &log::Record<'_>) -> String {
    format!(
        "[{}][tid:{}][{}][{}] {}\n",
        Local::now().format("%Y-%m-%dT%H:%M:%S%.3f"),
        get_thread_id(),
        record.level(),
        record.target(),
        record.args()
    )
}

fn get_thread_id() -> u64 {
    let thread_id = thread::current().id();
    let id_str = format!("{:?}", thread_id);
    id_str
        .trim_start_matches("ThreadId(")
        .trim_end_matches(')')
        .parse()
        .unwrap_or(0)
}

#[derive(Debug, Clone)]
pub struct LogConfig {
    pub level: log::LevelFilter,
    pub is_debug: bool,
    pub session_log_dir: PathBuf,
}

pub(crate) fn is_embedded_webdriver_mode() -> bool {
    (cfg!(debug_assertions) || cfg!(feature = "devtools"))
        && std::env::var_os("OPENBITFUN_WEBDRIVER_PORT").is_some()
}

fn resolve_logs_root() -> PathBuf {
    if let Some(path) = std::env::var_os("OPENBITFUN_LOG_DIR").map(PathBuf::from) {
        return path;
    }

    if let Some(path) = std::env::var_os("OPENBITFUN_E2E_LOG_DIR").map(PathBuf::from) {
        return path;
    }

    if is_embedded_webdriver_mode() {
        return std::env::temp_dir().join(format!(
            "{}-e2e-logs",
            openbitfun_core_types::product_identity::data_namespace()
        ));
    }

    get_path_manager_arc().logs_dir()
}

impl LogConfig {
    pub fn new(is_debug: bool) -> Self {
        let level = resolve_default_level(is_debug);

        let session_log_dir = create_session_log_dir();

        Self {
            level,
            is_debug,
            session_log_dir,
        }
    }
}

pub fn early_startup_log_path(session_log_dir: &Path) -> PathBuf {
    session_log_dir.join(EARLY_STARTUP_LOG_FILE_NAME)
}

pub fn native_startup_trace_path(session_log_dir: &Path) -> PathBuf {
    session_log_dir.join(NATIVE_STARTUP_TRACE_FILE_NAME)
}

pub fn install_early_file_logging(session_log_dir: &Path) -> Result<(), String> {
    let early_log_path = early_startup_log_path(session_log_dir);
    let early_logger = EarlyFileLogger::new(early_log_path.clone());
    let router = Box::leak(Box::new(SwitchingLogger::new(early_logger)));
    log::set_logger(router)
        .map_err(|_| "Failed to install global early startup logger".to_string())?;
    GLOBAL_LOG_ROUTER
        .set(router)
        .map_err(|_| "Global early startup logger is already registered".to_string())?;
    log::set_max_level(log::LevelFilter::Trace);
    log::info!(
        "Early startup logging initialized: path={}",
        early_log_path.display()
    );
    Ok(())
}

const fn level_filter_to_u8(level: log::LevelFilter) -> u8 {
    match level {
        log::LevelFilter::Off => 0,
        log::LevelFilter::Error => 1,
        log::LevelFilter::Warn => 2,
        log::LevelFilter::Info => 3,
        log::LevelFilter::Debug => 4,
        log::LevelFilter::Trace => 5,
    }
}

const fn u8_to_level_filter(value: u8) -> log::LevelFilter {
    match value {
        0 => log::LevelFilter::Off,
        1 => log::LevelFilter::Error,
        2 => log::LevelFilter::Warn,
        3 => log::LevelFilter::Info,
        4 => log::LevelFilter::Debug,
        5 => log::LevelFilter::Trace,
        _ => log::LevelFilter::Info,
    }
}

// Default to Debug in early development for easier diagnostics
fn resolve_default_level(_is_debug: bool) -> log::LevelFilter {
    log::LevelFilter::Debug
}

pub fn parse_log_level(value: &str) -> Option<log::LevelFilter> {
    match value.trim().to_lowercase().as_str() {
        "trace" => Some(log::LevelFilter::Trace),
        "debug" => Some(log::LevelFilter::Debug),
        "info" => Some(log::LevelFilter::Info),
        "warn" => Some(log::LevelFilter::Warn),
        "error" => Some(log::LevelFilter::Error),
        "off" => Some(log::LevelFilter::Off),
        _ => None,
    }
}

pub fn level_to_str(level: log::LevelFilter) -> &'static str {
    match level {
        log::LevelFilter::Trace => "trace",
        log::LevelFilter::Debug => "debug",
        log::LevelFilter::Info => "info",
        log::LevelFilter::Warn => "warn",
        log::LevelFilter::Error => "error",
        log::LevelFilter::Off => "off",
    }
}

pub fn register_runtime_log_state(initial_level: log::LevelFilter, session_log_dir: PathBuf) {
    let _ = SESSION_LOG_DIR.set(session_log_dir);
    CURRENT_LOG_LEVEL.store(level_filter_to_u8(initial_level), Ordering::Relaxed);
    log::set_max_level(initial_level);
}

pub fn current_runtime_log_level() -> log::LevelFilter {
    u8_to_level_filter(CURRENT_LOG_LEVEL.load(Ordering::Relaxed))
}

pub fn apply_runtime_log_level(level: log::LevelFilter, source: &str) {
    let old_level = current_runtime_log_level();
    if old_level == level {
        return;
    }

    log::set_max_level(level);
    CURRENT_LOG_LEVEL.store(level_filter_to_u8(level), Ordering::Relaxed);
    log::info!(
        "Runtime log level updated: old_level={}, new_level={}, source={}",
        level_to_str(old_level),
        level_to_str(level),
        source
    );
}

pub fn session_log_dir() -> Option<PathBuf> {
    SESSION_LOG_DIR.get().cloned()
}

pub fn flow_chat_log_path() -> PathBuf {
    session_log_dir()
        .unwrap_or_else(resolve_logs_root)
        .join(FLOW_CHAT_LOG_FILE_NAME)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeLoggingInfo {
    pub effective_level: String,
    pub session_log_dir: String,
    pub early_startup_log_path: String,
    pub native_startup_trace_path: String,
    pub app_log_path: String,
    pub ai_log_path: String,
    pub flashgrep_log_path: String,
    pub webview_log_path: String,
    pub flow_chat_log_path: String,
    pub previous_unexpected_exit: Option<crate::crash_diagnostics::UnexpectedExitInfo>,
}

pub fn get_runtime_logging_info() -> RuntimeLoggingInfo {
    let fallback_dir = resolve_logs_root();
    let session_dir = session_log_dir().unwrap_or(fallback_dir);

    RuntimeLoggingInfo {
        effective_level: level_to_str(current_runtime_log_level()).to_string(),
        session_log_dir: session_dir.to_string_lossy().to_string(),
        early_startup_log_path: early_startup_log_path(&session_dir)
            .to_string_lossy()
            .to_string(),
        native_startup_trace_path: native_startup_trace_path(&session_dir)
            .to_string_lossy()
            .to_string(),
        app_log_path: session_dir.join("app.log").to_string_lossy().to_string(),
        ai_log_path: session_dir.join("ai.log").to_string_lossy().to_string(),
        flashgrep_log_path: session_dir
            .join("flashgrep.log")
            .to_string_lossy()
            .to_string(),
        webview_log_path: session_dir
            .join("webview.log")
            .to_string_lossy()
            .to_string(),
        flow_chat_log_path: session_dir
            .join(FLOW_CHAT_LOG_FILE_NAME)
            .to_string_lossy()
            .to_string(),
        previous_unexpected_exit: crate::crash_diagnostics::previous_unexpected_exit(),
    }
}

fn rotated_flow_chat_log_path(path: &std::path::Path, index: usize) -> PathBuf {
    PathBuf::from(format!("{}.{}", path.to_string_lossy(), index))
}

fn rotate_flow_chat_log_if_needed(
    path: &std::path::Path,
    incoming_bytes: usize,
    max_file_size: u64,
) -> Result<(), String> {
    let current_size = fs::metadata(path)
        .map(|metadata| metadata.len())
        .unwrap_or(0);
    if current_size + incoming_bytes as u64 <= max_file_size {
        return Ok(());
    }

    let first_backup = rotated_flow_chat_log_path(path, 1);
    let second_backup = rotated_flow_chat_log_path(path, 2);
    if second_backup.exists() {
        fs::remove_file(&second_backup)
            .map_err(|error| format!("Failed to remove old Flow Chat log backup: {}", error))?;
    }
    if first_backup.exists() {
        fs::rename(&first_backup, &second_backup)
            .map_err(|error| format!("Failed to rotate Flow Chat log backup: {}", error))?;
    }
    if path.exists() {
        fs::rename(path, &first_backup)
            .map_err(|error| format!("Failed to rotate Flow Chat log: {}", error))?;
    }
    Ok(())
}

fn serialize_flow_chat_diagnostics(entries: &[Value]) -> Result<Vec<u8>, String> {
    if entries.is_empty() {
        return Ok(Vec::new());
    }
    if entries.len() > FLOW_CHAT_LOG_MAX_BATCH_ENTRIES {
        return Err(format!(
            "Flow Chat diagnostics batch exceeds {} entries",
            FLOW_CHAT_LOG_MAX_BATCH_ENTRIES
        ));
    }

    let mut output = Vec::new();
    for entry in entries {
        if !entry.is_object() {
            return Err("Flow Chat diagnostics entries must be JSON objects".to_string());
        }
        let serialized = serde_json::to_vec(entry)
            .map_err(|error| format!("Failed to serialize Flow Chat diagnostic: {}", error))?;
        if serialized.len() > FLOW_CHAT_LOG_MAX_ENTRY_BYTES {
            return Err(format!(
                "Flow Chat diagnostic entry exceeds {} bytes",
                FLOW_CHAT_LOG_MAX_ENTRY_BYTES
            ));
        }
        if output.len() + serialized.len() + 1 > FLOW_CHAT_LOG_MAX_BATCH_BYTES {
            return Err(format!(
                "Flow Chat diagnostics batch exceeds {} bytes",
                FLOW_CHAT_LOG_MAX_BATCH_BYTES
            ));
        }
        output.extend_from_slice(&serialized);
        output.push(b'\n');
    }
    Ok(output)
}

pub fn append_flow_chat_diagnostics(entries: &[Value]) -> Result<usize, String> {
    if entries.is_empty() {
        return Ok(0);
    }

    let output = serialize_flow_chat_diagnostics(entries)?;
    let _guard = FLOW_CHAT_DIAGNOSTICS_WRITE_LOCK
        .lock()
        .map_err(|_| "Flow Chat diagnostics writer lock is poisoned".to_string())?;
    let path = flow_chat_log_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("Failed to create Flow Chat log directory: {}", error))?;
    }
    rotate_flow_chat_log_if_needed(&path, output.len(), FLOW_CHAT_LOG_MAX_FILE_SIZE)?;
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|error| format!("Failed to open Flow Chat log: {}", error))?;
    file.write_all(&output)
        .map_err(|error| format!("Failed to write Flow Chat log: {}", error))?;
    file.flush()
        .map_err(|error| format!("Failed to flush Flow Chat log: {}", error))?;
    Ok(entries.len())
}

fn is_flashgrep_target(target: &str) -> bool {
    target.starts_with(FLASHGREP_LOG_TARGET_PREFIX)
}

pub fn create_session_log_dir() -> PathBuf {
    let logs_root = resolve_logs_root();

    let timestamp = Local::now().format("%Y%m%dT%H%M%S").to_string();
    let session_dir = logs_root.join(&timestamp);

    if let Err(e) = std::fs::create_dir_all(&logs_root) {
        eprintln!("Warning: Failed to create logs root directory: {}", e);
        return logs_root;
    }

    if let Err(e) = std::fs::create_dir_all(&session_dir) {
        eprintln!("Warning: Failed to create log session directory: {}", e);
        return logs_root;
    }

    session_dir
}

struct SyncingRotatingFileState {
    file: Option<File>,
    current_size: u64,
    last_sync: Option<Instant>,
    dirty_since_sync: bool,
    sync_count: u64,
}

/// Rotating file logger that invokes `File::sync_data()` (`FlushFileBuffers` on
/// Windows) immediately on ERROR records and periodically on lower-severity
/// records.
///
/// `tauri_plugin_log`'s built-in `RotatingFile` only calls `File::flush()`,
/// which is a no-op on Windows. Without `sync_data()`, NTFS can keep the
/// directory entry size at 0 bytes for many minutes even after crash records
/// have been written.
struct SyncingRotatingFileLogger {
    dir: PathBuf,
    file_name: String,
    path: PathBuf,
    max_size: u64,
    keep_backups: usize,
    periodic_sync_interval: Duration,
    state: Mutex<SyncingRotatingFileState>,
}

impl SyncingRotatingFileLogger {
    fn new(
        dir: PathBuf,
        file_name: impl Into<String>,
        max_size: u64,
        keep_backups: usize,
        periodic_sync_interval: Duration,
    ) -> Self {
        let file_name = file_name.into();
        let path = dir.join(format!("{}.log", file_name));
        let (file, current_size) = Self::open_append_file(&path);
        Self {
            dir,
            file_name,
            path,
            max_size,
            keep_backups,
            periodic_sync_interval,
            state: Mutex::new(SyncingRotatingFileState {
                file,
                current_size,
                last_sync: None,
                dirty_since_sync: false,
                sync_count: 0,
            }),
        }
    }

    fn open_append_file(path: &Path) -> (Option<File>, u64) {
        let opened = (|| -> std::io::Result<(File, u64)> {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            let file = OpenOptions::new().create(true).append(true).open(path)?;
            let size = file.metadata().map(|m| m.len()).unwrap_or(0);
            Ok((file, size))
        })();
        match opened {
            Ok((file, size)) => (Some(file), size),
            Err(error) => {
                eprintln!(
                    "Warning: Failed to open rotating log {}: {}",
                    path.display(),
                    error
                );
                (None, 0)
            }
        }
    }

    fn remove_old_backups(&self, max_backups: usize) {
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return;
        };
        let active_name = format!("{}.log", self.file_name);
        let prefix = format!("{}_", self.file_name);
        let mut backups: Vec<(PathBuf, String)> = entries
            .filter_map(|entry| {
                let path = entry.ok()?.path();
                let name = path.file_name()?.to_string_lossy().into_owned();
                if name == active_name {
                    return None;
                }
                let stamp = name.strip_prefix(&prefix)?.strip_suffix(".log")?;
                Some((path, stamp.to_string()))
            })
            .collect();
        backups.sort_by(|a, b| a.1.cmp(&b.1));
        if backups.len() > max_backups {
            let excess = backups.len() - max_backups;
            for (old_path, _) in backups.into_iter().take(excess) {
                let _ = fs::remove_file(old_path);
            }
        }
    }

    fn rotate(&self, state: &mut SyncingRotatingFileState) {
        if let Some(mut file) = state.file.take() {
            let _ = file.flush();
            let _ = file.sync_data();
        }
        if self.path.exists() {
            if self.keep_backups == 0 {
                let _ = fs::remove_file(&self.path);
            } else {
                self.remove_old_backups(self.keep_backups.saturating_sub(1));
                let stamp = Local::now().format("%Y-%m-%d_%H-%M-%S").to_string();
                let mut archive = self.dir.join(format!("{}_{}.log", self.file_name, stamp));
                if archive.exists() {
                    archive = self.dir.join(format!(
                        "{}_{}_{}.log",
                        self.file_name,
                        stamp,
                        Local::now().format("%3f")
                    ));
                }
                let _ = fs::rename(&self.path, &archive);
            }
        }
        let (file, current_size) = Self::open_append_file(&self.path);
        state.file = file;
        state.current_size = current_size;
        state.last_sync = None;
        state.dirty_since_sync = false;
    }

    fn write_formatted(&self, level: log::Level, line: &str) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let bytes = line.as_bytes();

        if state.file.is_none() {
            let (file, size) = Self::open_append_file(&self.path);
            state.file = file;
            state.current_size = size;
        }

        if state.current_size != 0 && state.current_size + bytes.len() as u64 > self.max_size {
            self.rotate(&mut state);
        }

        let Some(file) = state.file.as_mut() else {
            return;
        };
        if let Err(error) = file.write_all(bytes).and_then(|_| file.flush()) {
            eprintln!(
                "Warning: Failed to write rotating log {}: {}",
                self.path.display(),
                error
            );
            state.file = None;
            return;
        }
        state.current_size += bytes.len() as u64;
        state.dirty_since_sync = true;

        let must_sync = level <= log::Level::Error
            || state.last_sync.is_none()
            || state
                .last_sync
                .is_some_and(|last| last.elapsed() >= self.periodic_sync_interval);
        if must_sync {
            if let Some(file) = state.file.as_mut() {
                let _ = file.sync_data();
            }
            state.last_sync = Some(Instant::now());
            state.dirty_since_sync = false;
            state.sync_count += 1;
        }
    }

    #[cfg(test)]
    fn sync_count(&self) -> u64 {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .sync_count
    }
}

impl log::Log for SyncingRotatingFileLogger {
    fn enabled(&self, _metadata: &log::Metadata<'_>) -> bool {
        true
    }

    fn log(&self, record: &log::Record<'_>) {
        let line = format!("{}\n", record.args());
        self.write_formatted(record.level(), &line);
    }

    fn flush(&self) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !state.dirty_since_sync {
            return;
        }
        if let Some(file) = state.file.as_mut() {
            let _ = file.flush();
            let _ = file.sync_data();
            state.last_sync = Some(Instant::now());
            state.dirty_since_sync = false;
            state.sync_count += 1;
        }
    }
}

pub fn build_log_targets(config: &LogConfig) -> Vec<Target> {
    let mut targets = Vec::new();
    let session_dir = config.session_log_dir.clone();
    let use_stdout_only = is_embedded_webdriver_mode();

    if config.is_debug || use_stdout_only {
        targets.push(
            Target::new(TargetKind::Stdout)
                .filter(|metadata| {
                    let target = metadata.target();
                    !target.starts_with("ai")
                        && !target.starts_with("webview")
                        && !is_flashgrep_target(target)
                })
                .format(|out, message, record| {
                    let target = record.target();
                    let simplified_target = if target.starts_with("webview:") {
                        "webview"
                    } else {
                        target
                    };

                    let (level_color, reset) = match record.level() {
                        log::Level::Error => ("\x1b[31m", "\x1b[0m"), // Red
                        log::Level::Warn => ("\x1b[33m", "\x1b[0m"),  // Yellow
                        log::Level::Info => ("\x1b[32m", "\x1b[0m"),  // Green
                        log::Level::Debug => ("\x1b[36m", "\x1b[0m"), // Cyan
                        log::Level::Trace => ("\x1b[90m", "\x1b[0m"), // Gray
                    };

                    out.finish(format_args!(
                        "[{}][tid:{}][{}{}{}][{}] {}",
                        chrono::Local::now().format("%Y-%m-%dT%H:%M:%S%.3f"),
                        get_thread_id(),
                        level_color,
                        record.level(),
                        reset,
                        simplified_target,
                        message
                    ))
                }),
        );
    }

    if !use_stdout_only {
        let app_log_dir = session_dir.clone();
        targets.push(
            Target::new(TargetKind::Folder {
                path: app_log_dir,
                file_name: Some("app".into()),
            })
            .filter(|metadata| {
                let target = metadata.target();
                !target.starts_with("ai")
                    && !target.starts_with("webview")
                    && !is_flashgrep_target(target)
            })
            .format(format_log_plain),
        );

        let ai_log_dir = session_dir.clone();
        targets.push(
            Target::new(TargetKind::Folder {
                path: ai_log_dir,
                file_name: Some("ai".into()),
            })
            .filter(|metadata| metadata.target().starts_with("ai"))
            .format(format_log_plain),
        );

        let flashgrep_log_dir = session_dir.clone();
        targets.push(
            Target::new(TargetKind::Folder {
                path: flashgrep_log_dir,
                file_name: Some("flashgrep".into()),
            })
            .filter(|metadata| is_flashgrep_target(metadata.target()))
            .format(format_log_plain),
        );

        let webview_log_dir = session_dir;
        let webview_logger = SyncingRotatingFileLogger::new(
            webview_log_dir,
            "webview",
            WEBVIEW_LOG_MAX_FILE_SIZE,
            WEBVIEW_LOG_KEEP_BACKUPS,
            WEBVIEW_LOG_PERIODIC_SYNC_INTERVAL,
        );
        let webview_dispatch = fern::Dispatch::new()
            .chain(Box::new(webview_logger) as Box<dyn log::Log>);
        targets.push(
            Target::new(TargetKind::Dispatch(webview_dispatch))
                .filter(|metadata| metadata.target().starts_with("webview"))
                .format(format_log_plain),
        );
    }

    targets
}

const ACP_LOG_LEVEL_OVERRIDES: &[(&str, log::LevelFilter)] = &[
    // Upstream ACP JSON-RPC logs every session/update payload (including full
    // edit_file diffs) at DEBUG level, which can rotate app.log every few
    // minutes and evict useful backend diagnostics.
    ("agent_client_protocol", log::LevelFilter::Info),
    ("agent_client_protocol::jsonrpc", log::LevelFilter::Warn),
    ("agent_client_protocol_schema", log::LevelFilter::Warn),
];

fn configured_log_builder(log_targets: Vec<Target>) -> tauri_plugin_log::Builder {
    let mut builder = tauri_plugin_log::Builder::new()
        .level(log::LevelFilter::Trace)
        .level_for("ignore", log::LevelFilter::Off)
        .level_for("ignore::walk", log::LevelFilter::Off)
        .level_for("globset", log::LevelFilter::Off)
        .level_for("tracing", log::LevelFilter::Off)
        .level_for("opentelemetry_sdk", log::LevelFilter::Off)
        .level_for("opentelemetry-otlp", log::LevelFilter::Off)
        .level_for("notify", log::LevelFilter::Warn)
        .level_for("html5ever", log::LevelFilter::Warn)
        .level_for("selectors", log::LevelFilter::Warn)
        // These targets can emit hot-path trace diagnostics during event
        // routing. Keep debug diagnostics, warnings, and errors, but avoid
        // drowning useful app traces in mechanical noise.
        .level_for(
            "openbitfun_core::agentic::events::queue",
            log::LevelFilter::Debug,
        )
        .level_for(
            "openbitfun_core::agentic::events::router",
            log::LevelFilter::Debug,
        )
        .level_for(
            "openbitfun_agent_runtime::event_queue",
            log::LevelFilter::Debug,
        )
        .level_for(
            "openbitfun_agent_runtime::event_router",
            log::LevelFilter::Debug,
        )
        .level_for("hyper_util", log::LevelFilter::Info)
        .level_for("h2", log::LevelFilter::Info)
        .level_for("portable_pty", log::LevelFilter::Info)
        .level_for("russh", log::LevelFilter::Info)
        .level_for("grep_searcher", log::LevelFilter::Warn);

    for &(module, level) in ACP_LOG_LEVEL_OVERRIDES {
        builder = builder.level_for(module, level);
    }

    builder
        .targets(log_targets)
        .rotation_strategy(RotationStrategy::KeepSome(2)) // 1 active + 2 backups
        .max_file_size(10 * 1024 * 1024)
        .timezone_strategy(TimezoneStrategy::UseLocal)
        .clear_format()
}

pub fn build_log_command_plugin<R: Runtime>() -> TauriPlugin<R> {
    tauri_plugin_log::Builder::new().skip_logger().build()
}

pub fn build_log_plugin<R: Runtime>(log_targets: Vec<Target>) -> TauriPlugin<R> {
    configured_log_builder(log_targets).build()
}

pub fn build_log_handoff_plugin<R: Runtime>(log_targets: Vec<Target>) -> TauriPlugin<R> {
    tauri::plugin::Builder::new("logging-handoff")
        .setup(move |app_handle, _api| {
            let (_unused_plugin, max_level, runtime_logger) =
                configured_log_builder(log_targets).split(app_handle)?;
            let router = GLOBAL_LOG_ROUTER.get().copied().ok_or_else(|| {
                std::io::Error::other("Global early startup logger is not installed")
            })?;
            let early_log_path = router
                .install_runtime_backend(runtime_logger)
                .map_err(std::io::Error::other)?;
            log::set_max_level(max_level);
            log::info!(
                "Runtime logging backend ready: early_startup_log_path={}",
                early_log_path.display()
            );
            Ok(())
        })
        .build()
}

fn format_log_plain(
    out: fern::FormatCallback,
    message: &std::fmt::Arguments,
    record: &log::Record,
) {
    let target = record.target();
    let simplified_target = if target.starts_with("webview:") {
        "webview"
    } else {
        target
    };

    out.finish(format_args!(
        "[{}][tid:{}][{}][{}] {}",
        chrono::Local::now().format("%Y-%m-%dT%H:%M:%S%.3f"),
        get_thread_id(),
        record.level(),
        simplified_target,
        message
    ))
}

pub async fn cleanup_old_log_sessions() {
    tokio::time::sleep(tokio::time::Duration::from_secs(10)).await;

    let logs_root = resolve_logs_root();

    if let Err(e) = do_cleanup_log_sessions(&logs_root, MAX_LOG_SESSIONS).await {
        log::warn!("Failed to cleanup old log sessions: {}", e);
    }
}

async fn do_cleanup_log_sessions(
    logs_root: &PathBuf,
    max_sessions: usize,
) -> Result<(), std::io::Error> {
    let regex = regex::Regex::new(SESSION_DIR_PATTERN).map_err(|e| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("Invalid session dir pattern: {}", e),
        )
    })?;
    let mut entries = tokio::fs::read_dir(logs_root).await?;
    let mut session_dirs: Vec<String> = Vec::new();

    while let Some(entry) = entries.next_entry().await? {
        let metadata = entry.metadata().await?;
        if !metadata.is_dir() {
            continue;
        }

        let name = entry.file_name().to_string_lossy().to_string();
        if regex.is_match(&name) {
            session_dirs.push(name);
        }
    }

    session_dirs.sort();

    if session_dirs.len() <= max_sessions {
        return Ok(());
    }

    let excess_count = session_dirs.len() - max_sessions;
    let to_delete: Vec<_> = session_dirs.into_iter().take(excess_count).collect();

    log::info!("Cleaning up {} old log session(s)", to_delete.len());

    for session_name in to_delete {
        let session_path = logs_root.join(&session_name);
        match tokio::fs::remove_dir_all(&session_path).await {
            Ok(_) => {
                log::debug!("Removed old log session: {}", session_name);
            }
            Err(e) => {
                log::warn!("Failed to remove log session {}: {}", session_name, e);
            }
        }
    }

    Ok(())
}

pub fn spawn_log_cleanup_task() {
    tokio::spawn(async {
        cleanup_old_log_sessions().await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn early_file_logger_persists_and_flushes_each_record() {
        let temp_dir = tempfile::tempdir().expect("create temp dir");
        let path = temp_dir.path().join(EARLY_STARTUP_LOG_FILE_NAME);
        let logger = EarlyFileLogger::new(path.clone());
        let record = log::Record::builder()
            .level(log::Level::Error)
            .target("openbitfun_desktop::startup")
            .args(format_args!("Startup failed: code={}", 7))
            .build();

        logger.write_record(&record);

        let content = fs::read_to_string(path).expect("read early log");
        assert!(content.contains("[ERROR][openbitfun_desktop::startup]"));
        assert!(content.contains("Startup failed: code=7"));
    }

    #[test]
    fn serializes_flow_chat_diagnostics_as_bounded_json_lines() {
        let entries = vec![
            serde_json::json!({"sequence": 1, "message": "first"}),
            serde_json::json!({"sequence": 2, "message": "second"}),
        ];

        let serialized = serialize_flow_chat_diagnostics(&entries).expect("serialize entries");
        let text = String::from_utf8(serialized).expect("valid UTF-8");

        assert_eq!(text.lines().count(), 2);
        assert!(text.contains("\"sequence\":1"));
        assert!(text.ends_with('\n'));
        assert!(serialize_flow_chat_diagnostics(&[serde_json::json!("invalid")]).is_err());
    }

    #[test]
    fn rotates_flow_chat_log_before_the_next_batch_exceeds_the_limit() {
        let temp_dir = tempfile::tempdir().expect("create temp dir");
        let path = temp_dir.path().join(FLOW_CHAT_LOG_FILE_NAME);
        fs::write(&path, b"12345678").expect("write active log");

        rotate_flow_chat_log_if_needed(&path, 4, 10).expect("rotate log");

        assert!(!path.exists());
        assert_eq!(
            fs::read(rotated_flow_chat_log_path(&path, 1)).expect("read backup"),
            b"12345678"
        );
    }

    #[test]
    fn syncing_rotating_file_logger_syncs_immediately_on_error_and_throttles_debug() {
        let temp_dir = tempfile::tempdir().expect("create temp dir");
        let logger = SyncingRotatingFileLogger::new(
            temp_dir.path().to_path_buf(),
            "webview",
            1024 * 1024,
            2,
            Duration::from_secs(60),
        );

        let first_debug = log::Record::builder()
            .level(log::Level::Debug)
            .target("webview")
            .args(format_args!("[DEBUG] first startup log"))
            .build();
        log::Log::log(&logger, &first_debug);
        // First write syncs immediately so webview.log never sits at 0 bytes.
        assert_eq!(logger.sync_count(), 1);

        let second_debug = log::Record::builder()
            .level(log::Level::Debug)
            .target("webview")
            .args(format_args!("[DEBUG] second startup log"))
            .build();
        log::Log::log(&logger, &second_debug);
        // Subsequent debug record inside the periodic window does not force another fsync.
        assert_eq!(logger.sync_count(), 1);

        let crash_error = log::Record::builder()
            .level(log::Level::Error)
            .target("webview")
            .args(format_args!("[ERROR] [CRASH] TypeError: undefined.filter"))
            .build();
        log::Log::log(&logger, &crash_error);
        // ERROR / CRASH records MUST sync to disk immediately regardless of throttle interval.
        assert_eq!(logger.sync_count(), 2);

        let path = temp_dir.path().join("webview.log");
        let metadata = fs::metadata(&path).expect("stat webview.log");
        assert!(metadata.len() > 0);
        let content = fs::read_to_string(&path).expect("read webview.log");
        assert!(content.contains("first startup log"));
        assert!(content.contains("[CRASH] TypeError: undefined.filter"));
    }

    #[test]
    fn syncing_rotating_file_logger_rotates_and_keeps_bounded_backups() {
        let temp_dir = tempfile::tempdir().expect("create temp dir");
        let logger = SyncingRotatingFileLogger::new(
            temp_dir.path().to_path_buf(),
            "webview",
            24,
            2,
            Duration::from_secs(60),
        );

        for index in 0..5 {
            log::Log::log(
                &logger,
                &log::Record::builder()
                    .level(log::Level::Error)
                    .target("webview")
                    .args(format_args!("line-{}-0123456789abcdef", index))
                    .build(),
            );
        }

        let log_files: Vec<_> = fs::read_dir(temp_dir.path())
            .expect("read temp dir")
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".log"))
            .collect();
        // 1 active file + at most 2 backups = at most 3 files.
        assert!(log_files.len() <= 3, "unexpected log files: {:?}", log_files);
        let active = fs::read_to_string(temp_dir.path().join("webview.log")).expect("read active");
        assert!(active.contains("line-4-"));
    }

    #[test]
    fn acp_log_level_overrides_suppress_jsonrpc_debug_noise_while_keeping_warnings() {
        let mut dispatch = fern::Dispatch::new()
            .level(log::LevelFilter::Debug)
            .chain(std::io::stdout());
        for &(module, level) in ACP_LOG_LEVEL_OVERRIDES {
            dispatch = dispatch.level_for(module, level);
        }
        let (_max_level, logger) = dispatch.into_log();

        let jsonrpc_handlers_debug = log::MetadataBuilder::new()
            .level(log::Level::Debug)
            .target("agent_client_protocol::jsonrpc::handlers")
            .build();
        let jsonrpc_info = log::MetadataBuilder::new()
            .level(log::Level::Info)
            .target("agent_client_protocol::jsonrpc")
            .build();
        let jsonrpc_warn = log::MetadataBuilder::new()
            .level(log::Level::Warn)
            .target("agent_client_protocol::jsonrpc::handlers")
            .build();
        let acp_debug = log::MetadataBuilder::new()
            .level(log::Level::Debug)
            .target("agent_client_protocol::client")
            .build();
        let acp_info = log::MetadataBuilder::new()
            .level(log::Level::Info)
            .target("agent_client_protocol::client")
            .build();
        let desktop_debug = log::MetadataBuilder::new()
            .level(log::Level::Debug)
            .target("openbitfun_desktop_lib")
            .build();

        assert!(!logger.enabled(&jsonrpc_handlers_debug));
        assert!(!logger.enabled(&jsonrpc_info));
        assert!(logger.enabled(&jsonrpc_warn));
        assert!(!logger.enabled(&acp_debug));
        assert!(logger.enabled(&acp_info));
        assert!(logger.enabled(&desktop_debug));
    }
}

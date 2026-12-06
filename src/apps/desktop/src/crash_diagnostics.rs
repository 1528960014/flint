//! Crash diagnostics and local support bundle export.

use chrono::{Local, Utc};
use serde::{Deserialize, Serialize};
use std::backtrace::Backtrace;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use zip::write::SimpleFileOptions;

const RUN_STATE_FILE: &str = "run-state.json";
const CRASH_REPORT_FILE: &str = "crash-report.json";
const NATIVE_CRASH_LOG_FILE: &str = "native-crash.log";
const DIAGNOSTIC_METADATA_FILE: &str = "diagnostic-metadata.json";
const MAX_BUNDLED_LOG_SESSIONS: usize = 5;

static CURRENT_RUN_CONTEXT: OnceLock<RunContext> = OnceLock::new();
static PREVIOUS_UNEXPECTED_EXIT: OnceLock<Option<UnexpectedExitInfo>> = OnceLock::new();

#[derive(Debug, Clone)]
struct RunContext {
    logs_root: PathBuf,
    session_log_dir: PathBuf,
    run_state_path: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnexpectedExitInfo {
    pub detected: bool,
    pub started_at: Option<String>,
    pub session_log_dir: Option<String>,
    pub crash_report_path: Option<String>,
    pub category: UnexpectedExitCategory,
    pub notify_on_startup: bool,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum UnexpectedExitCategory {
    Crash,
    UncleanShutdown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunState {
    app_version: String,
    pid: u32,
    started_at: String,
    updated_at: String,
    session_log_dir: String,
    clean_shutdown: bool,
    shutdown_at: Option<String>,
    exit_reason: Option<String>,
    startup_trace_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CrashReport {
    app_version: String,
    pid: u32,
    crashed_at: String,
    session_log_dir: String,
    thread_name: Option<String>,
    thread_id: String,
    location: String,
    message: String,
    backtrace: String,
    os: String,
    arch: String,
    debug_assertions: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsBundleInfo {
    pub bundle_path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DiagnosticMetadata {
    exported_at: String,
    app_version: String,
    os: String,
    arch: String,
    debug_assertions: bool,
    current_pid: u32,
    current_log_info: crate::logging::RuntimeLoggingInfo,
    previous_unexpected_exit: Option<UnexpectedExitInfo>,
    platform_crash_report_hints: Vec<String>,
}

pub fn initialize_run_state(session_log_dir: PathBuf, startup_trace_id: &str) {
    let logs_root = session_log_dir
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| session_log_dir.clone());
    let run_state_path = logs_root.join(RUN_STATE_FILE);
    let previous = detect_previous_unexpected_exit(&run_state_path);
    let _ = PREVIOUS_UNEXPECTED_EXIT.set(previous);

    let context = RunContext {
        logs_root,
        session_log_dir: session_log_dir.clone(),
        run_state_path,
    };

    let state = RunState {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        pid: std::process::id(),
        started_at: Utc::now().to_rfc3339(),
        updated_at: Utc::now().to_rfc3339(),
        session_log_dir: session_log_dir.to_string_lossy().to_string(),
        clean_shutdown: false,
        shutdown_at: None,
        exit_reason: None,
        startup_trace_id: startup_trace_id.to_string(),
    };

    if let Err(error) = write_json_file(&context.run_state_path, &state) {
        eprintln!("Warning: Failed to write run state: {}", error);
    }

    let _ = CURRENT_RUN_CONTEXT.set(context);
}

pub fn previous_unexpected_exit() -> Option<UnexpectedExitInfo> {
    PREVIOUS_UNEXPECTED_EXIT.get().cloned().flatten()
}

pub fn log_previous_unexpected_exit_if_any() {
    if let Some(info) = previous_unexpected_exit() {
        if info.notify_on_startup {
            log::warn!(
                "Previous desktop session ended unexpectedly: session_log_dir={:?}, crash_report_path={:?}, reason={}",
                info.session_log_dir,
                info.crash_report_path,
                info.reason
            );
        } else {
            log::info!(
                "Previous desktop session did not record a clean shutdown: session_log_dir={:?}, reason={}",
                info.session_log_dir,
                info.reason
            );
        }
    }
}

pub fn mark_clean_shutdown(reason: &str) {
    let Some(context) = CURRENT_RUN_CONTEXT.get() else {
        return;
    };

    let now = Utc::now().to_rfc3339();
    let mut state =
        read_json_file::<RunState>(&context.run_state_path).unwrap_or_else(|_| RunState {
            app_version: env!("CARGO_PKG_VERSION").to_string(),
            pid: std::process::id(),
            started_at: now.clone(),
            updated_at: now.clone(),
            session_log_dir: context.session_log_dir.to_string_lossy().to_string(),
            clean_shutdown: false,
            shutdown_at: None,
            exit_reason: None,
            startup_trace_id: String::new(),
        });
    state.updated_at = now.clone();
    state.clean_shutdown = true;
    state.shutdown_at = Some(now);
    state.exit_reason = Some(reason.to_string());

    if let Err(error) = write_json_file(&context.run_state_path, &state) {
        log::warn!("Failed to mark clean shutdown: {}", error);
    }
}

pub fn write_panic_report(
    location: String,
    message: String,
    thread_name: Option<String>,
    thread_id: String,
) {
    let Some(context) = CURRENT_RUN_CONTEXT.get() else {
        return;
    };

    let report = CrashReport {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        pid: std::process::id(),
        crashed_at: Utc::now().to_rfc3339(),
        session_log_dir: context.session_log_dir.to_string_lossy().to_string(),
        thread_name,
        thread_id,
        location,
        message,
        backtrace: Backtrace::force_capture().to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        debug_assertions: cfg!(debug_assertions),
    };

    let crash_report_path = context.session_log_dir.join(CRASH_REPORT_FILE);
    if let Err(error) = write_json_file(&crash_report_path, &report) {
        eprintln!("Warning: Failed to write panic report: {}", error);
    }
}

pub fn export_diagnostics_bundle() -> Result<DiagnosticsBundleInfo, String> {
    let context = CURRENT_RUN_CONTEXT
        .get()
        .cloned()
        .ok_or_else(|| "Crash diagnostics are not initialized".to_string())?;

    let diagnostics_dir = context.logs_root.join("diagnostics");
    fs::create_dir_all(&diagnostics_dir)
        .map_err(|error| format!("Failed to create diagnostics directory: {}", error))?;

    let filename = format!(
        "openbitfun-diagnostics-{}.zip",
        Local::now().format("%Y%m%dT%H%M%S")
    );
    let bundle_path = diagnostics_dir.join(filename);
    let file = File::create(&bundle_path)
        .map_err(|error| format!("Failed to create diagnostics bundle: {}", error))?;
    let mut zip = zip::ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

    let metadata = DiagnosticMetadata {
        exported_at: Utc::now().to_rfc3339(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        debug_assertions: cfg!(debug_assertions),
        current_pid: std::process::id(),
        current_log_info: crate::logging::get_runtime_logging_info(),
        previous_unexpected_exit: previous_unexpected_exit(),
        platform_crash_report_hints: platform_crash_report_hints(),
    };
    add_json_entry(&mut zip, DIAGNOSTIC_METADATA_FILE, &metadata, options)?;

    if context.run_state_path.exists() {
        add_file_entry(&mut zip, &context.run_state_path, RUN_STATE_FILE, options)?;
    }

    for session_dir in recent_session_dirs(&context.logs_root, MAX_BUNDLED_LOG_SESSIONS)? {
        let name = session_dir
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("unknown-session");
        add_directory_entries(
            &mut zip,
            &session_dir,
            &format!("sessions/{}", name),
            options,
        )?;
    }

    zip.finish()
        .map_err(|error| format!("Failed to finish diagnostics bundle: {}", error))?;

    Ok(DiagnosticsBundleInfo {
        bundle_path: bundle_path.to_string_lossy().to_string(),
    })
}

fn detect_previous_unexpected_exit(run_state_path: &Path) -> Option<UnexpectedExitInfo> {
    let state = read_json_file::<RunState>(run_state_path).ok()?;
    if state.clean_shutdown {
        return None;
    }

    let session_log_dir = if state.session_log_dir.is_empty() {
        None
    } else {
        Some(state.session_log_dir.clone())
    };
    let panic_report_path = session_log_dir
        .as_ref()
        .map(PathBuf::from)
        .map(|path| path.join(CRASH_REPORT_FILE))
        .filter(|path| path.exists());
    let native_crash_log_path = session_log_dir
        .as_ref()
        .map(PathBuf::from)
        .map(|path| path.join(NATIVE_CRASH_LOG_FILE))
        .filter(|path| path.exists());

    let (crash_report_path, category, reason) = if let Some(path) = panic_report_path {
        (
            Some(path.to_string_lossy().to_string()),
            UnexpectedExitCategory::Crash,
            "Previous run wrote a crash report before shutdown".to_string(),
        )
    } else if let Some(path) = native_crash_log_path {
        (
            Some(path.to_string_lossy().to_string()),
            UnexpectedExitCategory::Crash,
            "Previous run recorded a native exception crash log before shutdown".to_string(),
        )
    } else {
        (
            None,
            UnexpectedExitCategory::UncleanShutdown,
            "Previous run state was not marked as clean shutdown".to_string(),
        )
    };
    let notify_on_startup = matches!(category, UnexpectedExitCategory::Crash);

    Some(UnexpectedExitInfo {
        detected: true,
        started_at: Some(state.started_at),
        session_log_dir,
        crash_report_path,
        category,
        notify_on_startup,
        reason,
    })
}

fn recent_session_dirs(logs_root: &Path, limit: usize) -> Result<Vec<PathBuf>, String> {
    let pattern = regex::Regex::new(r"^\d{8}T\d{6}$")
        .map_err(|error| format!("Invalid log session pattern: {}", error))?;
    let mut entries = Vec::new();
    for entry in fs::read_dir(logs_root)
        .map_err(|error| format!("Failed to read logs directory: {}", error))?
    {
        let entry = entry.map_err(|error| format!("Failed to read logs entry: {}", error))?;
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
            continue;
        };
        if pattern.is_match(name) {
            entries.push(path);
        }
    }

    entries.sort();
    entries.reverse();
    entries.truncate(limit);
    entries.reverse();
    Ok(entries)
}

fn add_directory_entries(
    zip: &mut zip::ZipWriter<File>,
    dir: &Path,
    archive_prefix: &str,
    options: SimpleFileOptions,
) -> Result<(), String> {
    for entry in fs::read_dir(dir)
        .map_err(|error| format!("Failed to read directory {}: {}", dir.display(), error))?
    {
        let entry = entry.map_err(|error| format!("Failed to read directory entry: {}", error))?;
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        let archive_path = format!("{}/{}", archive_prefix, name);

        if path.is_dir() {
            add_directory_entries(zip, &path, &archive_path, options)?;
        } else if path.is_file() {
            add_file_entry(zip, &path, &archive_path, options)?;
        }
    }

    Ok(())
}

fn add_json_entry<T: Serialize>(
    zip: &mut zip::ZipWriter<File>,
    archive_path: &str,
    value: &T,
    options: SimpleFileOptions,
) -> Result<(), String> {
    let content = serde_json::to_vec_pretty(value)
        .map_err(|error| format!("Failed to serialize {}: {}", archive_path, error))?;
    zip.start_file(normalize_archive_path(archive_path), options)
        .map_err(|error| {
            format!(
                "Failed to add {} to diagnostics bundle: {}",
                archive_path, error
            )
        })?;
    zip.write_all(&content).map_err(|error| {
        format!(
            "Failed to write {} to diagnostics bundle: {}",
            archive_path, error
        )
    })
}

fn add_file_entry(
    zip: &mut zip::ZipWriter<File>,
    source_path: &Path,
    archive_path: &str,
    options: SimpleFileOptions,
) -> Result<(), String> {
    let mut file = File::open(source_path)
        .map_err(|error| format!("Failed to open {}: {}", source_path.display(), error))?;
    zip.start_file(normalize_archive_path(archive_path), options)
        .map_err(|error| {
            format!(
                "Failed to add {} to diagnostics bundle: {}",
                archive_path, error
            )
        })?;
    let mut buffer = [0_u8; 16 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| format!("Failed to read {}: {}", source_path.display(), error))?;
        if read == 0 {
            break;
        }
        zip.write_all(&buffer[..read]).map_err(|error| {
            format!(
                "Failed to write {} to diagnostics bundle: {}",
                archive_path, error
            )
        })?;
    }
    Ok(())
}

fn normalize_archive_path(path: &str) -> String {
    path.replace('\\', "/")
}

fn write_json_file<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("Failed to create {}: {}", parent.display(), error))?;
    }
    let content = serde_json::to_vec_pretty(value)
        .map_err(|error| format!("Failed to serialize {}: {}", path.display(), error))?;
    fs::write(path, content)
        .map_err(|error| format!("Failed to write {}: {}", path.display(), error))
}

fn read_json_file<T: for<'de> Deserialize<'de>>(path: &Path) -> Result<T, String> {
    let content =
        fs::read(path).map_err(|error| format!("Failed to read {}: {}", path.display(), error))?;
    serde_json::from_slice(&content)
        .map_err(|error| format!("Failed to parse {}: {}", path.display(), error))
}

fn platform_crash_report_hints() -> Vec<String> {
    match std::env::consts::OS {
        "macos" => vec![
            "~/Library/Logs/DiagnosticReports".to_string(),
            "Console.app Diagnostic Reports".to_string(),
        ],
        "windows" => vec![
            "Session native-crash.log".to_string(),
            "Windows Error Reporting".to_string(),
            "Event Viewer > Windows Logs > Application".to_string(),
        ],
        "linux" => vec!["coredumpctl".to_string(), "systemd-coredump".to_string()],
        _ => Vec::new(),
    }
}

/// Installs an OS-level native unhandled-exception fallback logger.
///
/// Must be called after `initialize_run_state` so the session log directory is
/// already known. On Windows this registers `SetUnhandledExceptionFilter` using
/// pre-allocated paths and fixed stack buffers so native crashes (access
/// violations, stack overflows, illegal instructions, heap corruption, etc.)
/// can still leave `native-crash.log` on disk even when the Rust panic hook
/// never runs.
pub fn install_native_crash_handler() {
    #[cfg(windows)]
    windows_native_crash::install();
}

/// Fixed-capacity stack buffer implementing `std::fmt::Write` with zero heap
/// allocation, safe to use inside an unhandled native exception filter.
struct FixedStackBuf<const N: usize> {
    buf: [u8; N],
    len: usize,
}

impl<const N: usize> FixedStackBuf<N> {
    const fn new() -> Self {
        Self {
            buf: [0u8; N],
            len: 0,
        }
    }

    fn as_bytes(&self) -> &[u8] {
        &self.buf[..self.len]
    }
}

impl<const N: usize> std::fmt::Write for FixedStackBuf<N> {
    fn write_str(&mut self, s: &str) -> std::fmt::Result {
        let remaining = N.saturating_sub(self.len);
        if remaining == 0 {
            return Ok(());
        }
        let bytes = s.as_bytes();
        let copy_len = bytes.len().min(remaining);
        self.buf[self.len..self.len + copy_len].copy_from_slice(&bytes[..copy_len]);
        self.len += copy_len;
        Ok(())
    }
}

fn windows_exception_code_name(code: u32) -> &'static str {
    match code {
        0xC000_0005 => "STATUS_ACCESS_VIOLATION",
        0xC000_0006 => "STATUS_IN_PAGE_ERROR",
        0xC000_001D => "STATUS_ILLEGAL_INSTRUCTION",
        0xC000_0025 => "STATUS_NONCONTINUABLE_EXCEPTION",
        0xC000_0026 => "STATUS_INVALID_DISPOSITION",
        0xC000_008C => "STATUS_ARRAY_BOUNDS_EXCEEDED",
        0xC000_008D => "STATUS_FLOAT_DENORMAL_OPERAND",
        0xC000_008E => "STATUS_FLOAT_DIVIDE_BY_ZERO",
        0xC000_0090 => "STATUS_FLOAT_INVALID_OPERATION",
        0xC000_0091 => "STATUS_FLOAT_OVERFLOW",
        0xC000_0092 => "STATUS_FLOAT_STACK_CHECK",
        0xC000_0093 => "STATUS_FLOAT_UNDERFLOW",
        0xC000_0094 => "STATUS_INTEGER_DIVIDE_BY_ZERO",
        0xC000_0095 => "STATUS_INTEGER_OVERFLOW",
        0xC000_0096 => "STATUS_PRIVILEGED_INSTRUCTION",
        0xC000_00FD => "STATUS_STACK_OVERFLOW",
        0xC000_0374 => "STATUS_HEAP_CORRUPTION",
        0xC000_0409 => "STATUS_STACK_BUFFER_OVERRUN",
        0x8000_0001 => "STATUS_GUARD_PAGE_VIOLATION",
        0x8000_0002 => "STATUS_DATATYPE_MISALIGNMENT",
        0x8000_0003 => "STATUS_BREAKPOINT",
        0xE06D_7363 => "MSVC_CPP_EXCEPTION",
        _ => "UNKNOWN_EXCEPTION",
    }
}

fn access_violation_operation_name(op: usize) -> &'static str {
    match op {
        0 => "read",
        1 => "write",
        8 => "execute_dep",
        _ => "other",
    }
}

#[derive(Debug, Clone, Copy)]
struct NativeExceptionSnapshot {
    year: u16,
    month: u16,
    day: u16,
    hour: u16,
    minute: u16,
    second: u16,
    millis: u16,
    pid: u32,
    tid: u32,
    exception_code: u32,
    exception_flags: u32,
    exception_address: usize,
    access_violation_op: Option<usize>,
    access_violation_target: Option<usize>,
}

fn write_native_exception_core<W: std::fmt::Write>(
    out: &mut W,
    snapshot: &NativeExceptionSnapshot,
    frames: &[usize],
) {
    let _ = writeln!(out, "=== Flint Native Unhandled Exception ===");
    let _ = writeln!(
        out,
        "timestamp_utc={:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        snapshot.year,
        snapshot.month,
        snapshot.day,
        snapshot.hour,
        snapshot.minute,
        snapshot.second,
        snapshot.millis
    );
    let _ = writeln!(out, "app_version={}", env!("CARGO_PKG_VERSION"));
    let _ = writeln!(out, "pid={} tid={}", snapshot.pid, snapshot.tid);
    let _ = writeln!(
        out,
        "exception_code=0x{:08X} ({})",
        snapshot.exception_code,
        windows_exception_code_name(snapshot.exception_code)
    );
    let _ = writeln!(out, "exception_flags=0x{:08X}", snapshot.exception_flags);
    let _ = writeln!(
        out,
        "exception_address=0x{:016X}",
        snapshot.exception_address
    );
    if let (Some(op), Some(target)) = (
        snapshot.access_violation_op,
        snapshot.access_violation_target,
    ) {
        let _ = writeln!(
            out,
            "fault_access={} ({}) fault_target=0x{:016X}",
            access_violation_operation_name(op),
            op,
            target
        );
    }
    let _ = writeln!(out, "stack_frames={}", frames.len());
    for (index, addr) in frames.iter().enumerate() {
        let _ = writeln!(out, "  #{:02} 0x{:016X}", index, addr);
    }
}

#[cfg(windows)]
mod windows_native_crash {
    use super::{
        write_native_exception_core, FixedStackBuf, NativeExceptionSnapshot, CURRENT_RUN_CONTEXT,
        NATIVE_CRASH_LOG_FILE,
    };
    use std::ffi::c_void;
    use std::fmt::Write as _;
    use std::os::windows::ffi::OsStrExt;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::OnceLock;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, HMODULE, INVALID_HANDLE_VALUE};
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, FlushFileBuffers, WriteFile, FILE_APPEND_DATA, FILE_ATTRIBUTE_NORMAL,
        FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_ALWAYS,
    };
    use windows::Win32::System::Diagnostics::Debug::{
        RtlCaptureStackBackTrace, SetUnhandledExceptionFilter, EXCEPTION_CONTINUE_SEARCH,
        EXCEPTION_POINTERS,
    };
    use windows::Win32::System::LibraryLoader::{
        GetModuleFileNameW, GetModuleHandleExW, GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
        GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
    };
    use windows::Win32::System::SystemInformation::GetSystemTime;
    use windows::Win32::System::Threading::{
        GetCurrentProcessId, GetCurrentThreadId, SetThreadStackGuarantee,
    };

    const MAX_STACK_FRAMES: usize = 32;
    const STACK_GUARANTEE_BYTES: u32 = 32 * 1024;

    static NATIVE_CRASH_LOG_PATH_WIDE: OnceLock<Vec<u16>> = OnceLock::new();
    static NATIVE_CRASH_HANDLER_INSTALLED: AtomicBool = AtomicBool::new(false);
    static NATIVE_CRASH_RECORDED: AtomicBool = AtomicBool::new(false);

    pub(super) fn install() {
        let Some(context) = CURRENT_RUN_CONTEXT.get() else {
            return;
        };
        let path = context.session_log_dir.join(NATIVE_CRASH_LOG_FILE);
        let wide_path: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let _ = NATIVE_CRASH_LOG_PATH_WIDE.set(wide_path);

        if NATIVE_CRASH_HANDLER_INSTALLED.swap(true, Ordering::SeqCst) {
            return;
        }

        unsafe {
            let mut guarantee = STACK_GUARANTEE_BYTES;
            let _ = SetThreadStackGuarantee(&mut guarantee);
            let _ = SetUnhandledExceptionFilter(Some(unhandled_exception_filter));
        }
    }

    unsafe extern "system" fn unhandled_exception_filter(
        exception_info: *const EXCEPTION_POINTERS,
    ) -> i32 {
        if NATIVE_CRASH_RECORDED.swap(true, Ordering::SeqCst) {
            return EXCEPTION_CONTINUE_SEARCH;
        }

        let Some(wide_path) = NATIVE_CRASH_LOG_PATH_WIDE.get() else {
            return EXCEPTION_CONTINUE_SEARCH;
        };

        let st = unsafe { GetSystemTime() };
        let pid = unsafe { GetCurrentProcessId() };
        let tid = unsafe { GetCurrentThreadId() };

        let (code, flags, address, av_op, av_target) = if !exception_info.is_null() {
            let record_ptr = unsafe { (*exception_info).ExceptionRecord };
            if !record_ptr.is_null() {
                let record = unsafe { &*record_ptr };
                let code = record.ExceptionCode.0 as u32;
                let (av_op, av_target) =
                    if (code == 0xC000_0005 || code == 0xC000_0006) && record.NumberParameters >= 2
                    {
                        (
                            Some(record.ExceptionInformation[0]),
                            Some(record.ExceptionInformation[1]),
                        )
                    } else {
                        (None, None)
                    };
                (
                    code,
                    record.ExceptionFlags,
                    record.ExceptionAddress as usize,
                    av_op,
                    av_target,
                )
            } else {
                (0, 0, 0, None, None)
            }
        } else {
            (0, 0, 0, None, None)
        };

        let mut raw_frames: [*mut c_void; MAX_STACK_FRAMES] = [std::ptr::null_mut(); MAX_STACK_FRAMES];
        let captured = unsafe { RtlCaptureStackBackTrace(0, &mut raw_frames, None) } as usize;
        let mut frame_addrs = [0usize; MAX_STACK_FRAMES];
        let frame_count = captured.min(MAX_STACK_FRAMES);
        for index in 0..frame_count {
            frame_addrs[index] = raw_frames[index] as usize;
        }

        let snapshot = NativeExceptionSnapshot {
            year: st.wYear,
            month: st.wMonth,
            day: st.wDay,
            hour: st.wHour,
            minute: st.wMinute,
            second: st.wSecond,
            millis: st.wMilliseconds,
            pid,
            tid,
            exception_code: code,
            exception_flags: flags,
            exception_address: address,
            access_violation_op: av_op,
            access_violation_target: av_target,
        };

        // Phase 1: Flush core crash header & raw stack addresses without
        // touching the OS loader lock or Rust heap allocator.
        let mut core_buf = FixedStackBuf::<4096>::new();
        write_native_exception_core(&mut core_buf, &snapshot, &frame_addrs[..frame_count]);

        let handle = match unsafe {
            CreateFileW(
                PCWSTR(wide_path.as_ptr()),
                FILE_APPEND_DATA.0,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                None,
                OPEN_ALWAYS,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )
        } {
            Ok(h) if !h.is_invalid() && h != INVALID_HANDLE_VALUE => h,
            _ => return EXCEPTION_CONTINUE_SEARCH,
        };

        let mut written = 0u32;
        unsafe {
            let _ = WriteFile(handle, Some(core_buf.as_bytes()), Some(&mut written), None);
            let _ = FlushFileBuffers(handle);
        }

        // Phase 2: Best-effort module+RVA resolution so crashes in native DLLs
        // or stripped binaries still map cleanly to offsets.
        let mut module_buf = FixedStackBuf::<4096>::new();
        let _ = writeln!(&mut module_buf, "resolved_modules:");
        unsafe { write_module_offset(&mut module_buf, "fault", address) };
        for (index, &frame_addr) in frame_addrs[..frame_count].iter().enumerate() {
            let mut label = FixedStackBuf::<16>::new();
            let _ = write!(&mut label, "#{:02}", index);
            if let Ok(label_str) = std::str::from_utf8(label.as_bytes()) {
                unsafe { write_module_offset(&mut module_buf, label_str, frame_addr) };
            }
        }
        let _ = writeln!(&mut module_buf, "=== End Native Unhandled Exception ===");

        let mut written_modules = 0u32;
        unsafe {
            let _ = WriteFile(
                handle,
                Some(module_buf.as_bytes()),
                Some(&mut written_modules),
                None,
            );
            let _ = FlushFileBuffers(handle);
            let _ = CloseHandle(handle);
        }

        EXCEPTION_CONTINUE_SEARCH
    }

    unsafe fn write_module_offset<const N: usize>(
        out: &mut FixedStackBuf<N>,
        label: &str,
        address: usize,
    ) {
        if address == 0 {
            return;
        }
        let mut module = HMODULE::default();
        let ok = unsafe {
            GetModuleHandleExW(
                GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS
                    | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                PCWSTR(address as *const u16),
                &mut module,
            )
        };
        if ok.is_err() || module.is_invalid() {
            return;
        }
        let base = module.0 as usize;
        let rva = address.saturating_sub(base);
        let mut name_wide = [0u16; 260];
        let name_len = unsafe { GetModuleFileNameW(Some(module), &mut name_wide) } as usize;
        if name_len == 0 {
            let _ = writeln!(out, "  {} <unknown>+0x{:X}", label, rva);
            return;
        }
        let slice = &name_wide[..name_len.min(name_wide.len())];
        // Extract basename after the last '\\' or '/' without allocating.
        let start = slice
            .iter()
            .rposition(|&c| c == b'\\' as u16 || c == b'/' as u16)
            .map(|idx| idx + 1)
            .unwrap_or(0);
        let mut ascii_name = FixedStackBuf::<128>::new();
        for &unit in &slice[start..] {
            let ch = if (0x20..=0x7E).contains(&unit) {
                unit as u8 as char
            } else {
                '?'
            };
            let _ = ascii_name.write_char(ch);
        }
        let module_name = std::str::from_utf8(ascii_name.as_bytes()).unwrap_or("<unknown>");
        let _ = writeln!(out, "  {} {}+0x{:X}", label, module_name, rva);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn detects_previous_unclean_run_state_with_crash_report() {
        let temp_dir = std::env::temp_dir().join(format!(
            "openbitfun-crash-diagnostics-test-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system time should be after unix epoch")
                .as_nanos()
        ));
        let session_dir = temp_dir.join("20260528T120000");
        fs::create_dir_all(&session_dir).expect("test session directory should be created");
        fs::write(session_dir.join(CRASH_REPORT_FILE), "{}")
            .expect("test crash report should be written");

        let run_state = RunState {
            app_version: "test".to_string(),
            pid: 123,
            started_at: "2026-05-28T12:00:00Z".to_string(),
            updated_at: "2026-05-28T12:00:01Z".to_string(),
            session_log_dir: session_dir.to_string_lossy().to_string(),
            clean_shutdown: false,
            shutdown_at: None,
            exit_reason: None,
            startup_trace_id: "test-trace".to_string(),
        };
        let run_state_path = temp_dir.join(RUN_STATE_FILE);
        write_json_file(&run_state_path, &run_state).expect("test run state should be written");

        let info = detect_previous_unexpected_exit(&run_state_path)
            .expect("unclean run state should be detected");
        assert!(info.detected);
        assert_eq!(
            info.session_log_dir.as_deref(),
            Some(session_dir.to_string_lossy().as_ref())
        );
        assert!(info.crash_report_path.is_some());
        assert_eq!(info.category, UnexpectedExitCategory::Crash);
        assert!(info.notify_on_startup);

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn ignores_previous_clean_run_state() {
        let temp_dir = std::env::temp_dir().join(format!(
            "openbitfun-crash-diagnostics-clean-test-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system time should be after unix epoch")
                .as_nanos()
        ));
        fs::create_dir_all(&temp_dir).expect("test directory should be created");
        let run_state = RunState {
            app_version: "test".to_string(),
            pid: 123,
            started_at: "2026-05-28T12:00:00Z".to_string(),
            updated_at: "2026-05-28T12:00:01Z".to_string(),
            session_log_dir: temp_dir.to_string_lossy().to_string(),
            clean_shutdown: true,
            shutdown_at: Some("2026-05-28T12:00:02Z".to_string()),
            exit_reason: Some("test".to_string()),
            startup_trace_id: "test-trace".to_string(),
        };
        let run_state_path = temp_dir.join(RUN_STATE_FILE);
        write_json_file(&run_state_path, &run_state).expect("test run state should be written");

        assert!(detect_previous_unexpected_exit(&run_state_path).is_none());

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn records_unclean_shutdown_without_startup_notification_when_no_crash_report() {
        let temp_dir = std::env::temp_dir().join(format!(
            "openbitfun-crash-diagnostics-unclean-test-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system time should be after unix epoch")
                .as_nanos()
        ));
        let session_dir = temp_dir.join("20260528T120000");
        fs::create_dir_all(&session_dir).expect("test session directory should be created");

        let run_state = RunState {
            app_version: "test".to_string(),
            pid: 123,
            started_at: "2026-05-28T12:00:00Z".to_string(),
            updated_at: "2026-05-28T12:00:01Z".to_string(),
            session_log_dir: session_dir.to_string_lossy().to_string(),
            clean_shutdown: false,
            shutdown_at: None,
            exit_reason: None,
            startup_trace_id: "test-trace".to_string(),
        };
        let run_state_path = temp_dir.join(RUN_STATE_FILE);
        write_json_file(&run_state_path, &run_state).expect("test run state should be written");

        let info = detect_previous_unexpected_exit(&run_state_path)
            .expect("unclean run state should still be recorded");
        assert!(info.detected);
        assert!(info.crash_report_path.is_none());
        assert_eq!(info.category, UnexpectedExitCategory::UncleanShutdown);
        assert!(!info.notify_on_startup);

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn detects_previous_unclean_run_state_with_native_crash_log() {
        let temp_dir = std::env::temp_dir().join(format!(
            "openbitfun-crash-diagnostics-native-test-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system time should be after unix epoch")
                .as_nanos()
        ));
        let session_dir = temp_dir.join("20261206T193110");
        fs::create_dir_all(&session_dir).expect("test session directory should be created");
        let native_log = session_dir.join(NATIVE_CRASH_LOG_FILE);
        fs::write(&native_log, "=== Flint Native Unhandled Exception ===\n")
            .expect("test native crash log should be written");

        let run_state = RunState {
            app_version: "test".to_string(),
            pid: 456,
            started_at: "2026-12-06T11:31:10Z".to_string(),
            updated_at: "2026-12-06T11:31:10Z".to_string(),
            session_log_dir: session_dir.to_string_lossy().to_string(),
            clean_shutdown: false,
            shutdown_at: None,
            exit_reason: None,
            startup_trace_id: "test-trace".to_string(),
        };
        let run_state_path = temp_dir.join(RUN_STATE_FILE);
        write_json_file(&run_state_path, &run_state).expect("test run state should be written");

        let info = detect_previous_unexpected_exit(&run_state_path)
            .expect("native crash run state should be detected");
        assert!(info.detected);
        assert_eq!(
            info.crash_report_path.as_deref(),
            Some(native_log.to_string_lossy().as_ref())
        );
        assert_eq!(info.category, UnexpectedExitCategory::Crash);
        assert!(info.notify_on_startup);
        assert!(info.reason.contains("native exception"));

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn formats_native_exception_core_into_fixed_stack_buffer() {
        let snapshot = NativeExceptionSnapshot {
            year: 2026,
            month: 12,
            day: 6,
            hour: 11,
            minute: 31,
            second: 10,
            millis: 14,
            pid: 31364,
            tid: 20,
            exception_code: 0xC000_0005,
            exception_flags: 0,
            exception_address: 0x0000_7FF7_1234_5678,
            access_violation_op: Some(1),
            access_violation_target: Some(0x0000_0000_0000_0018),
        };
        let frames = [0x0000_7FF7_1234_5678usize, 0x0000_7FF7_1234_9999usize];
        let mut buf = FixedStackBuf::<1024>::new();
        write_native_exception_core(&mut buf, &snapshot, &frames);

        let text = std::str::from_utf8(buf.as_bytes()).expect("valid utf-8");
        assert!(text.contains("timestamp_utc=2026-12-06T11:31:10.014Z"));
        assert!(text.contains("pid=31364 tid=20"));
        assert!(text.contains("exception_code=0xC0000005 (STATUS_ACCESS_VIOLATION)"));
        assert!(text.contains("fault_access=write (1) fault_target=0x0000000000000018"));
        assert!(text.contains("#00 0x00007FF712345678"));
        assert!(text.contains("#01 0x00007FF712349999"));

        // Verify small buffers truncate safely without panicking.
        let mut tiny = FixedStackBuf::<32>::new();
        write_native_exception_core(&mut tiny, &snapshot, &frames);
        assert_eq!(tiny.as_bytes().len(), 32);
    }
}

//! Host-side dispatch for Spark framework primitives (`shell.exec`, `fs.*`, `os.info`,
//! `net.fetch`).
//!
//! Why this exists
//! ---------------
//! The original Spark design routed every `app.*` call through a Bun/Node Worker
//! (`resources/worker_host.js`). That gives apps a real V8 sandbox for arbitrary
//! `worker.js` code, but it forces every app — even ones that just want to shell out
//! to `git` — to depend on having Bun or Node installed and a worker runtime online.
//!
//! With this module the host can serve framework-primitive RPCs directly from Rust,
//! so MiniApps that only use `app.shell.exec` / `app.fs.*` / `app.net.fetch` can run
//! with `permissions.node.enabled = false` and no JS Worker at all.
//!
//! Routing rules (must match `useMiniAppBridge.ts`):
//! - `worker.call` for methods in `fs.*`, `shell.*`, `os.*`, `net.*` always go through
//!   the host. User `worker.js` cannot override these names anymore in node-disabled mode.
//! - All other methods (custom user RPCs and `storage.*`) keep going through the worker
//!   pool when the app has `node.enabled = true`. `storage.*` is served by the manager
//!   directly from the Tauri command layer regardless of node.enabled.
//!
//! Standalone daemon adapters route reserved methods here before consulting a JS worker.

pub use crate::host_routing::is_host_primitive;
use crate::host_routing::{
    fs_policy_scopes, host_allowed_by_allowlist, plan_fs_host_call, plan_fs_legacy_path_check,
    FS_READ_FILE_BASE64,
    plan_shell_host_call, shell_exec_default_env, split_host_method, FsAccessMode,
    SparkFsHostCallPlan, SparkHostPlanError, SparkHostPlanErrorKind,
};
use crate::model::SparkPermissions;
use crate::permission_policy::{resolve_policy_with_request, SparkPermissionPolicyRequest};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use flint_host_paths::confined::{validate_absolute, Directory, Entry};
use serde_json::{json, Value};
use std::fmt;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SparkHostDispatchErrorKind {
    Parse,
    Validation,
    Io,
    Service,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SparkHostDispatchError {
    kind: SparkHostDispatchErrorKind,
    message: String,
}

impl SparkHostDispatchError {
    pub fn parse(message: impl Into<String>) -> Self {
        Self {
            kind: SparkHostDispatchErrorKind::Parse,
            message: message.into(),
        }
    }

    pub fn validation(message: impl Into<String>) -> Self {
        Self {
            kind: SparkHostDispatchErrorKind::Validation,
            message: message.into(),
        }
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self {
            kind: SparkHostDispatchErrorKind::Io,
            message: message.into(),
        }
    }

    pub fn service(message: impl Into<String>) -> Self {
        Self {
            kind: SparkHostDispatchErrorKind::Service,
            message: message.into(),
        }
    }

    pub fn kind(&self) -> SparkHostDispatchErrorKind {
        self.kind
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for SparkHostDispatchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for SparkHostDispatchError {}

pub type SparkHostDispatchResult<T> = Result<T, SparkHostDispatchError>;

/// Dispatch a framework-primitive RPC on the host.
///
/// `perms` and the path arguments are used to build a permission policy with the
/// same shape `worker_host.js` consumes, then the namespace-specific handler is
/// invoked.
pub async fn dispatch_host(
    perms: &SparkPermissions,
    app_id: &str,
    app_data_dir: &Path,
    workspace_dir: Option<&Path>,
    granted_paths: &[PathBuf],
    method: &str,
    params: Value,
) -> SparkHostDispatchResult<Value> {
    if method == FS_READ_FILE_BASE64 {
        return read_appdata_raster(perms, app_data_dir, &params).await;
    }
    let policy_request = SparkPermissionPolicyRequest::from_paths(
        app_id,
        app_data_dir,
        workspace_dir,
        granted_paths,
    );
    let policy = resolve_policy_with_request(perms, &policy_request);
    let (ns, name) = split_host_method(method)
        .ok_or_else(|| SparkHostDispatchError::parse(format!("invalid method: {}", method)))?;
    match ns {
        "fs" => dispatch_fs(&policy, name, &params).await,
        "shell" => dispatch_shell(&policy, app_data_dir, workspace_dir, name, &params).await,
        "os" => dispatch_os(name).await,
        "net" => dispatch_net(&policy, name, &params).await,
        _ => Err(SparkHostDispatchError::validation(format!(
            "unsupported host namespace: {}",
            ns
        ))),
    }
}

async fn read_appdata_raster(
    perms: &SparkPermissions,
    app_data_dir: &Path,
    params: &Value,
) -> SparkHostDispatchResult<Value> {
    let allowed = perms.fs.as_ref().and_then(|fs| fs.read.as_ref())
        .is_some_and(|scopes| scopes.iter().any(|scope| scope == "{appdata}"));
    if !allowed { return Err(deny("readFileBase64 requires fs.read {appdata}")); }
    let relative = params.get("path").and_then(Value::as_str)
        .filter(|path| !path.is_empty()).ok_or_else(|| deny("readFileBase64 requires path"))?;
    let root = tokio::fs::canonicalize(app_data_dir).await.map_err(|e| SparkHostDispatchError::io(e.to_string()))?;
    let path = tokio::fs::canonicalize(app_data_dir.join(relative)).await.map_err(|e| SparkHostDispatchError::io(e.to_string()))?;
    if !path.starts_with(&root) { return Err(deny("readFileBase64 path is outside app data")); }
    let (format, mime) = match path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("png") => (image::ImageFormat::Png, "image/png"),
        Some("jpg" | "jpeg") => (image::ImageFormat::Jpeg, "image/jpeg"),
        Some("webp") => (image::ImageFormat::WebP, "image/webp"),
        _ => return Err(deny("readFileBase64 supports PNG, JPEG and WebP only")),
    };
    let metadata = tokio::fs::metadata(&path).await.map_err(|e| SparkHostDispatchError::io(e.to_string()))?;
    if !metadata.is_file() || metadata.len() > 16 * 1024 * 1024 { return Err(deny("image must be a regular file up to 16 MiB")); }
    let bytes = tokio::fs::read(&path).await.map_err(|e| SparkHostDispatchError::io(e.to_string()))?;
    tokio::task::spawn_blocking(move || {
        if image::guess_format(&bytes).ok() != Some(format) { return Err(deny("raster header does not match extension")); }
        let mut reader = image::ImageReader::with_format(std::io::Cursor::new(&bytes), format);
        let mut limits = image::Limits::default(); limits.max_image_width = Some(8192); limits.max_image_height = Some(8192); limits.max_alloc = Some(128 * 1024 * 1024); reader.limits(limits);
        reader.into_dimensions().map_err(|_| deny("invalid raster image"))?;
        Ok(Value::String(format!("data:{mime};base64,{}", BASE64.encode(bytes))))
    }).await.map_err(|e| SparkHostDispatchError::service(e.to_string()))?
}

fn deny<S: Into<String>>(msg: S) -> SparkHostDispatchError {
    SparkHostDispatchError::validation(msg)
}

fn allowed_scope(
    policy: &Value,
    target: &Path,
    mode: FsAccessMode,
) -> SparkHostDispatchResult<PathBuf> {
    validate_absolute(target).map_err(|_| deny("Invalid filesystem path"))?;
    fs_policy_scopes(policy, mode)
        .into_iter()
        .map(PathBuf::from)
        .filter(|scope| scope.is_absolute() && target.starts_with(scope))
        .max_by_key(|scope| scope.components().count())
        .ok_or_else(|| deny("Filesystem path not allowed"))
}

fn host_plan_error(error: SparkHostPlanError) -> SparkHostDispatchError {
    match error.kind() {
        SparkHostPlanErrorKind::Parse => SparkHostDispatchError::parse(error.message().to_string()),
        SparkHostPlanErrorKind::Validation => {
            SparkHostDispatchError::validation(error.message().to_string())
        }
    }
}

// Search only host installation directories; neither the caller's cwd nor a
// relative/user-controlled PATH entry can supply an allowlisted executable.
fn trusted_program_dirs() -> Vec<PathBuf> {
    #[cfg(unix)]
    {
        ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"]
            .into_iter()
            .map(PathBuf::from)
            .collect()
    }
    #[cfg(windows)]
    {
        let mut roots = Vec::new();
        if let Some(system) = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
        {
            roots.push(system.join("System32"));
            roots.push(system.join("System32/OpenSSH"));
            roots.push(system.join("System32/WindowsPowerShell/v1.0"));
        }
        for key in ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(root) = std::env::var_os(key)
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
                .and_then(|p| p.canonicalize().ok())
            {
                roots.push(root.join("Git/cmd"));
                roots.push(root.join("nodejs"));
                if let Some(path) = std::env::var_os("PATH") {
                    roots.extend(
                        std::env::split_paths(&path)
                            .filter(|dir| dir.is_absolute())
                            .filter_map(|dir| dir.canonicalize().ok())
                            .filter(|dir| dir.starts_with(&root)),
                    );
                }
            }
        }
        roots
    }
}

fn resolve_shell_program(
    allow: &[String],
    requested: &str,
    roots: &[PathBuf],
) -> SparkHostDispatchResult<PathBuf> {
    let supplied = Path::new(requested);
    let name = supplied
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| deny("Invalid program"))?;
    let key = if cfg!(windows) {
        name.to_ascii_lowercase()
    } else {
        name.to_owned()
    };
    let key = if cfg!(windows) {
        key.strip_suffix(".exe").unwrap_or(&key)
    } else {
        &key
    };
    if key.is_empty()
        || !key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'+'))
        || !allow.iter().any(|a| {
            if cfg!(windows) {
                a.eq_ignore_ascii_case(key)
            } else {
                a == key
            }
        })
    {
        return Err(deny("Command not in allowlist"));
    }
    let executable = if cfg!(windows) {
        format!("{key}.exe")
    } else {
        key.to_owned()
    };
    let names = std::env::join_paths(roots).map_err(|_| deny("Invalid host program directory"))?;
    let program = which::which_in(
        executable,
        Some(names),
        roots
            .first()
            .ok_or_else(|| deny("No host program directories"))?,
    )
    .and_then(|p| {
        p.canonicalize()
            .map_err(|_| which::Error::CannotFindBinaryPath)
    })
    .map_err(|_| deny("Allowlisted program not found in host installation"))?;
    if !roots
        .iter()
        .filter_map(|dir| dir.canonicalize().ok())
        .any(|dir| program.starts_with(dir))
        || (cfg!(windows)
            && !program
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("exe")))
    {
        return Err(deny("Program resolved outside trusted host directories"));
    }
    if (supplied != Path::new(name) || requested != name)
        && (!supplied.is_absolute() || supplied.canonicalize().ok().as_ref() != Some(&program))
    {
        return Err(deny("Program path does not match host installation"));
    }
    Ok(program)
}

async fn dispatch_fs(policy: &Value, name: &str, params: &Value) -> SparkHostDispatchResult<Value> {
    let plan = plan_fs_host_call(name, params).map_err(host_plan_error)?;
    // Preserve the old additional check when a named-operand call includes path.
    if let Some(check) = plan_fs_legacy_path_check(name, params) {
        allowed_scope(policy, &check.path, check.mode)?;
    }
    let policy = policy.clone();
    tokio::task::spawn_blocking(move || {
        use FsAccessMode::{Read as R, Write as W};
        let io = |e: std::io::Error| SparkHostDispatchError::io(format!("Filesystem operation failed: {e}"));
        let entry = |path: &Path, mode| {
            let scope = allowed_scope(&policy, path, mode)?;
            Entry::authorized(&scope, path).map_err(io)
        };
        match plan {
            SparkFsHostCallPlan::ReadFile { path, encoding_base64 } => {
                let mut bytes = Vec::new();
                entry(&path, R)?.read().map_err(io)?.read_to_end(&mut bytes).map_err(io)?;
                Ok(Value::String(if encoding_base64 { BASE64.encode(bytes) } else { String::from_utf8_lossy(&bytes).into_owned() }))
            }
            SparkFsHostCallPlan::WriteFile { path, data } => {
                entry(&path, W)?.write(false).map_err(io)?.write_all(data.as_bytes()).map_err(io)?;
                Ok(Value::Null)
            }
            SparkFsHostCallPlan::AppendFile { path, data } => {
                entry(&path, W)?.write(true).map_err(io)?.write_all(data.as_bytes()).map_err(io)?;
                Ok(Value::Null)
            }
            SparkFsHostCallPlan::ReadDir { path } => {
                Ok(Value::Array(entry(&path, R)?.list().map_err(io)?.into_iter().map(|(name, is_dir)| json!({
                    "name": name.to_string_lossy(), "path": path.join(name.as_os_str()), "isDirectory": is_dir,
                })).collect()))
            }
            SparkFsHostCallPlan::Stat { path } => {
                let meta = entry(&path, R)?.metadata().map_err(io)?;
                Ok(json!({"size":meta.len(),"isDirectory":meta.is_dir(),"isFile":meta.is_file()}))
            }
            SparkFsHostCallPlan::Access { path } => {
                entry(&path, R)?.metadata().map_err(io)?;
                Ok(Value::Null)
            }
            SparkFsHostCallPlan::Mkdir { path, recursive } => {
                let scope = allowed_scope(&policy, &path, W)?;
                if recursive && scope != path {
                    let root = Directory::open(&scope).map_err(io)?;
                    root.mkdir_all(path.strip_prefix(scope).map_err(|_| deny("Invalid scope"))?).map_err(io)?;
                } else {
                    let target = entry(&path, W)?;
                    match target.mkdir() {
                        Err(e) if recursive && e.kind() == std::io::ErrorKind::AlreadyExists && target.metadata().map_err(io)?.is_dir() => (),
                        other => other.map_err(io)?,
                    }
                }
                Ok(Value::Null)
            }
            SparkFsHostCallPlan::Rm { path, recursive, force } => {
                let scope = allowed_scope(&policy, &path, W)?;
                match Entry::authorized(&scope, &path).and_then(|e| e.remove(recursive)) {
                    Err(e) if force && e.kind() == std::io::ErrorKind::NotFound => (),
                    other => other.map_err(io)?,
                }
                Ok(Value::Null)
            }
            SparkFsHostCallPlan::CopyFile { src, dst } => {
                let mut input = entry(&src, R)?.read().map_err(io)?;
                let mut output = entry(&dst, W)?.write(false).map_err(io)?;
                std::io::copy(&mut input, &mut output).map_err(io)?;
                Ok(Value::Null)
            }
            SparkFsHostCallPlan::Rename { old_path, new_path } => {
                entry(&old_path, W)?.rename(&entry(&new_path, W)?).map_err(io)?;
                Ok(Value::Null)
            }
        }
    }).await.map_err(|e| SparkHostDispatchError::service(format!("Filesystem task failed: {e}")))?
}

async fn dispatch_shell(
    policy: &Value,
    app_data_dir: &Path,
    workspace_dir: Option<&Path>,
    name: &str,
    params: &Value,
) -> SparkHostDispatchResult<Value> {
    let roots = tokio::task::spawn_blocking(trusted_program_dirs)
        .await
        .map_err(|e| {
            SparkHostDispatchError::service(format!("shell.exec program dirs task failed: {e}"))
        })?;
    dispatch_shell_in(policy, app_data_dir, workspace_dir, name, params, &roots).await
}

async fn dispatch_shell_in(
    policy: &Value,
    app_data_dir: &Path,
    workspace_dir: Option<&Path>,
    name: &str,
    params: &Value,
    roots: &[PathBuf],
) -> SparkHostDispatchResult<Value> {
    let plan =
        plan_shell_host_call(name, params, workspace_dir, app_data_dir).map_err(host_plan_error)?;

    let allow: Vec<String> = policy
        .get("shell")
        .and_then(|v| v.get("allow"))
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let argv = plan
        .argv
        .as_ref()
        .ok_or_else(|| deny("Missing program arguments"))?;
    let first_token = plan.first_token.clone();
    let plan_cwd = plan.cwd.clone();
    let policy_owned = policy.clone();
    let app_data_owned = app_data_dir.to_path_buf();
    let workspace_owned = workspace_dir.map(Path::to_path_buf);
    let roots_owned = roots.to_vec();
    let (program, safe_cwd) = tokio::task::spawn_blocking(move || {
        let program = resolve_shell_program(&allow, &first_token, &roots_owned)?;
        let safe_cwd = resolve_shell_cwd(
            &plan_cwd,
            &policy_owned,
            &app_data_owned,
            workspace_owned.as_deref(),
        )?;
        Ok::<_, SparkHostDispatchError>((program, safe_cwd))
    })
    .await
    .map_err(|e| {
        SparkHostDispatchError::service(format!("shell.exec path resolution task failed: {e}"))
    })??;
    let mut cmd = crate::process::create_tokio_command(program.as_os_str());
    cmd.args(&argv[1..]);
    cmd.env(
        "PATH",
        std::env::join_paths(roots).map_err(|_| deny("Invalid host program directory"))?,
    );
    cmd.current_dir(&safe_cwd);
    // Match worker_host.js: never let git prompt for credentials, force C locale so
    // stdout parsing is deterministic.
    for (key, value) in shell_exec_default_env() {
        cmd.env(key, value);
    }
    const MAX_SHELL_OUTPUT_BYTES: u64 = 4 * 1024 * 1024;
    let output = crate::process::output_with_timeout(
        &mut cmd,
        Duration::from_millis(plan.timeout_ms),
        Some(MAX_SHELL_OUTPUT_BYTES),
    )
    .await
    .map_err(|e| {
                if e.kind() == std::io::ErrorKind::TimedOut {
                    SparkHostDispatchError::service(format!(
                        "shell.exec timed out after {}ms",
                        plan.timeout_ms
                    ))
                } else {
                    SparkHostDispatchError::service(format!("shell.exec spawn failed: {}", e))
                }
            })?;

    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    let code = output.status.code().unwrap_or(-1);

    if !output.status.success() {
        // Mirror worker_host.js (which uses Node `execAsync`, rejecting on non-zero
        // exit with stderr in the message).
        let msg = if !stderr.trim().is_empty() {
            stderr.trim().to_string()
        } else {
            format!("shell.exec exit {}", code)
        };
        return Err(SparkHostDispatchError::service(msg));
    }

    Ok(json!({ "stdout": stdout, "stderr": stderr, "exit_code": code }))
}

fn resolve_shell_cwd(
    requested: &Path,
    policy: &Value,
    app_data_dir: &Path,
    workspace_dir: Option<&Path>,
) -> SparkHostDispatchResult<PathBuf> {
    if requested
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(deny("shell.exec cwd must not contain parent traversal"));
    }

    // Never resolve a relative cwd against the daemon's own process CWD; anchor
    // relative paths to workspace_dir (if present) or app_data_dir.
    let candidate = if requested.is_absolute() {
        requested.to_path_buf()
    } else {
        let base = workspace_dir.unwrap_or(app_data_dir);
        base.join(requested)
    };
    if candidate
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(deny("shell.exec cwd must not contain parent traversal"));
    }

    // If the default app_data_dir has not yet been materialized on disk, ensure
    // it exists only when its parent directory already exists and is a real dir
    // (not a symlink/reparse point) so fresh Sparks do not fail on first shell.exec.
    if !candidate.exists() && candidate == app_data_dir {
        if let Some(parent) = app_data_dir.parent() {
            if let Ok(meta) = std::fs::symlink_metadata(parent) {
                let parent_is_link = {
                    #[cfg(windows)]
                    {
                        use std::os::windows::fs::MetadataExt;
                        meta.file_type().is_symlink() || (meta.file_attributes() & 0x0400 != 0)
                    }
                    #[cfg(not(windows))]
                    {
                        meta.file_type().is_symlink()
                    }
                };
                if meta.is_dir() && !parent_is_link {
                    let _ = std::fs::create_dir(app_data_dir);
                }
            }
        }
    }

    // Use dunce::canonicalize to avoid Windows `\\?\` verbatim prefixes that break
    // downstream tools like git/cmd/node when passed as current_dir.
    let canonical_cwd = dunce::canonicalize(&candidate)
        .map_err(|_| deny("shell.exec cwd does not exist"))?;
    if !canonical_cwd.is_dir() {
        return Err(deny("shell.exec cwd must be a directory"));
    }

    let mut allowed_roots: Vec<PathBuf> = Vec::new();
    if let Ok(root) = dunce::canonicalize(app_data_dir) {
        allowed_roots.push(root);
    }
    if let Some(ws) = workspace_dir {
        if let Ok(root) = dunce::canonicalize(ws) {
            allowed_roots.push(root);
        }
    }
    for scope in fs_policy_scopes(policy, FsAccessMode::Read)
        .into_iter()
        .chain(fs_policy_scopes(policy, FsAccessMode::Write))
    {
        if let Ok(root) = dunce::canonicalize(Path::new(&scope)) {
            allowed_roots.push(root);
        }
    }
    if allowed_roots
        .iter()
        .any(|root| canonical_cwd.starts_with(root))
    {
        Ok(canonical_cwd)
    } else {
        Err(deny("shell.exec cwd is outside permitted directories"))
    }
}

async fn dispatch_os(name: &str) -> SparkHostDispatchResult<Value> {
    if name != "info" {
        return Err(SparkHostDispatchError::validation(format!(
            "unknown os method: {}",
            name
        )));
    }
    let platform = if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "windows") {
        "win32"
    } else {
        "linux"
    };
    let cpus = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    Ok(json!({
        "platform": platform,
        "homedir": dirs::home_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
        "tmpdir": std::env::temp_dir().to_string_lossy(),
        "cpus": cpus,
        // memory stats are not available without an extra crate; report 0 for parity
        // with `os.totalmem()` semantics ("unknown") rather than failing the call.
        "totalmem": 0u64,
        "freemem": 0u64,
    }))
}

async fn dispatch_net(
    policy: &Value,
    name: &str,
    params: &Value,
) -> SparkHostDispatchResult<Value> {
    if name != "fetch" {
        return Err(SparkHostDispatchError::validation(format!(
            "unknown net method: {}",
            name
        )));
    }
    let url = params.get("url").and_then(|v| v.as_str()).unwrap_or("");
    if url.is_empty() {
        return Err(SparkHostDispatchError::parse("missing url"));
    }
    let parsed = reqwest::Url::parse(url)
        .map_err(|e| SparkHostDispatchError::parse(format!("invalid url: {}", e)))?;

    let allow: Vec<String> = policy
        .get("net")
        .and_then(|v| v.get("allow"))
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let mut method = reqwest::Method::from_bytes(
        params
            .get("method")
            .and_then(|v| v.as_str())
            .unwrap_or("GET")
            .as_bytes(),
    )
    .map_err(|error| SparkHostDispatchError::parse(format!("invalid method: {error}")))?;
    let mut request_headers = reqwest::header::HeaderMap::new();
    if let Some(header_values) = params.get("headers").and_then(|v| v.as_object()) {
        for (k, v) in header_values {
            if let Some(vs) = v.as_str() {
                let name =
                    reqwest::header::HeaderName::from_bytes(k.as_bytes()).map_err(|error| {
                        SparkHostDispatchError::parse(format!("invalid header name: {error}"))
                    })?;
                if matches!(
                    name,
                    reqwest::header::HOST
                        | reqwest::header::CONTENT_LENGTH
                        | reqwest::header::TRANSFER_ENCODING
                ) {
                    return Err(deny(format!("Header is controlled by the host: {name}")));
                }
                let value = reqwest::header::HeaderValue::from_str(vs).map_err(|error| {
                    SparkHostDispatchError::parse(format!("invalid header value: {error}"))
                })?;
                request_headers.insert(name, value);
            }
        }
    }
    let mut body = params
        .get("body")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let mut current_url = parsed;

    for redirect_count in 0..=5 {
        validate_network_target(&current_url, &allow).await?;
        let host = current_url
            .host_str()
            .ok_or_else(|| SparkHostDispatchError::parse("URL has no host"))?;
        let pinned_address = resolve_public_address(&current_url).await?;
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(60))
            .resolve(host, pinned_address)
            .build()
            .map_err(|error| {
                SparkHostDispatchError::service(format!("net.fetch client: {error}"))
            })?;
        let mut request = client.request(method.clone(), current_url.clone());
        for (name, value) in &request_headers {
            request = request.header(name, value);
        }
        if let Some(body) = body.as_ref() {
            request = request.body(body.clone());
        }
        let mut response = request
            .send()
            .await
            .map_err(|error| SparkHostDispatchError::service(format!("net.fetch: {error}")))?;

        if response.status().is_redirection() {
            if redirect_count == 5 {
                return Err(deny("net.fetch exceeded the redirect limit"));
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or_else(|| deny("Redirect response is missing a valid Location header"))?;
            let next_url = current_url
                .join(location)
                .map_err(|error| deny(format!("Invalid redirect URL: {error}")))?;
            redirect_request(
                &current_url,
                &next_url,
                response.status(),
                &mut method,
                &mut request_headers,
                &mut body,
            )?;
            current_url = next_url;
            continue;
        }

        const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
        if response
            .content_length()
            .is_some_and(|length| length > MAX_RESPONSE_BYTES as u64)
        {
            return Err(deny("net.fetch response exceeds 16 MiB"));
        }
        let status = response.status().as_u16();
        let mut headers_out = serde_json::Map::new();
        for (name, value) in response.headers() {
            if let Ok(value) = value.to_str() {
                headers_out.insert(name.as_str().to_string(), Value::String(value.to_string()));
            }
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| SparkHostDispatchError::service(format!("net.fetch read: {error}")))?
        {
            if bytes.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
                return Err(deny("net.fetch response exceeds 16 MiB"));
            }
            bytes.extend_from_slice(&chunk);
        }
        return Ok(json!({
            "status": status,
            "headers": Value::Object(headers_out),
            "body": String::from_utf8_lossy(&bytes),
        }));
    }

    Err(deny("net.fetch redirect handling failed"))
}

fn redirect_request(
    from: &reqwest::Url,
    to: &reqwest::Url,
    status: reqwest::StatusCode,
    method: &mut reqwest::Method,
    headers: &mut reqwest::header::HeaderMap,
    body: &mut Option<String>,
) -> SparkHostDispatchResult<()> {
    if from.scheme() == "https" && to.scheme() != "https" {
        return Err(deny("HTTPS redirect downgrade is forbidden"));
    }
    // URL origins include the effective port. Once lost, credentials cannot
    // reappear on a later hop, even when following a redirect back to A.
    if from.origin() != to.origin() {
        headers.clear(); // application-specific token headers are sensitive too
        *body = None;
    }
    if (status == reqwest::StatusCode::SEE_OTHER && *method != reqwest::Method::HEAD)
        || (matches!(
            status,
            reqwest::StatusCode::MOVED_PERMANENTLY | reqwest::StatusCode::FOUND
        ) && *method == reqwest::Method::POST)
    {
        *method = reqwest::Method::GET;
        *body = None;
        headers.remove(reqwest::header::CONTENT_TYPE);
        headers.remove(reqwest::header::CONTENT_ENCODING);
    }
    Ok(())
}

async fn validate_network_target(
    url: &reqwest::Url,
    allow: &[String],
) -> SparkHostDispatchResult<()> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err(deny("Only http(s) URLs are allowed"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(deny("Credentials in network URLs are forbidden"));
    }
    let host = url
        .host_str()
        .ok_or_else(|| SparkHostDispatchError::parse("URL has no host"))?;
    if !host_allowed_by_allowlist(allow, host) {
        return Err(deny(format!("Domain not in allowlist: {host}")));
    }
    Ok(())
}

async fn resolve_public_address(url: &reqwest::Url) -> SparkHostDispatchResult<SocketAddr> {
    let host = url
        .host_str()
        .ok_or_else(|| SparkHostDispatchError::parse("URL has no host"))?;
    let port = url
        .port_or_known_default()
        .ok_or_else(|| SparkHostDispatchError::parse("URL has no port"))?;
    let mut addresses = tokio::net::lookup_host((host, port))
        .await
        .map_err(|error| {
            SparkHostDispatchError::service(format!("net.fetch DNS lookup: {error}"))
        })?;
    let mut public = None;
    let mut resolved_any = false;
    for address in addresses.by_ref() {
        resolved_any = true;
        if is_private_network_address(address.ip()) {
            return Err(deny(format!(
                "Network target resolves to a private or local address: {}",
                address.ip()
            )));
        }
        public.get_or_insert(address);
    }
    if !resolved_any {
        return Err(SparkHostDispatchError::service(
            "net.fetch DNS lookup returned no addresses",
        ));
    }
    public.ok_or_else(|| deny("Network target has no public address"))
}

fn is_private_network_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => is_private_ipv4(address),
        IpAddr::V6(address) => is_private_ipv6(address),
    }
}

fn is_private_ipv4(address: Ipv4Addr) -> bool {
    let [a, b, _, _] = address.octets();
    address.is_private()
        || address.is_loopback()
        || address.is_link_local()
        || address.is_unspecified()
        || address.is_multicast()
        || address == Ipv4Addr::BROADCAST
        || a == 0
        || (a == 100 && (64..=127).contains(&b))
        || (a == 192 && b == 0)
        || a >= 240
}

fn is_private_ipv6(address: Ipv6Addr) -> bool {
    let segments = address.segments();
    address.is_loopback()
        || address.is_unspecified()
        || address.is_multicast()
        || (segments[0] & 0xfe00) == 0xfc00
        || (segments[0] & 0xffc0) == 0xfe80
        || address.to_ipv4_mapped().is_some_and(is_private_ipv4)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_routing::command_basename_for_allowlist;
    use crate::model::{ShellPermissions, SparkPermissions};

    #[tokio::test]
    async fn confined_fs_uses_granted_handles_for_all_operands() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let policy = json!({"fs": {"read": [root], "write": [root]}});
        let a = root.join("assets/nested");
        dispatch_fs(&policy, "mkdir", &json!({"path":a,"recursive":true}))
            .await
            .unwrap();
        dispatch_fs(
            &policy,
            "writeFile",
            &json!({"path":a.join("a"),"data":"one"}),
        )
        .await
        .unwrap();
        dispatch_fs(
            &policy,
            "appendFile",
            &json!({"path":a.join("a"),"data":"two"}),
        )
        .await
        .unwrap();
        dispatch_fs(
            &policy,
            "copyFile",
            &json!({"src":a.join("a"),"dst":a.join("b")}),
        )
        .await
        .unwrap();
        dispatch_fs(
            &policy,
            "rename",
            &json!({"oldPath":a.join("b"),"newPath":a.join("c")}),
        )
        .await
        .unwrap();
        assert_eq!(
            dispatch_fs(&policy, "readFile", &json!({"path":a.join("c")}))
                .await
                .unwrap(),
            "onetwo"
        );
        // Construct the wire spelling directly: Windows PathBuf::join on a
        // verbatim base can normalize the invalid components in the fixture.
        for tail in ["new/../other", "new/./child", "new//child"] {
            let path = format!("{}/{tail}", root.display());
            assert!(
                dispatch_fs(&policy, "mkdir", &json!({"path":path,"recursive":true}))
                    .await
                    .is_err()
            );
        }
        assert!(!root.join("new").exists());
        assert!(dispatch_fs(&json!({}), "access", &json!({"path":a}))
            .await
            .is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn confined_fs_denies_directory_and_leaf_links_including_dangling() {
        use std::os::unix::fs::symlink;
        let granted = tempfile::tempdir().unwrap();
        let private = tempfile::tempdir().unwrap();
        let root = granted.path().canonicalize().unwrap();
        let target = private.path().join("untouched");
        let policy = json!({"fs": {"read":[root],"write":[root]}});
        symlink(private.path(), root.join("link")).unwrap();
        symlink(&target, root.join("dangling")).unwrap();
        for rel in ["link/untouched", "dangling"] {
            assert!(dispatch_fs(
                &policy,
                "appendFile",
                &json!({"path":root.join(rel),"data":"no"})
            )
            .await
            .is_err());
        }
        assert!(dispatch_fs(
            &policy,
            "mkdir",
            &json!({"path":root.join("link/new"),"recursive":true})
        )
        .await
        .is_err());
        assert!(!target.exists());
        assert!(!private.path().join("new").exists());
    }

    #[test]
    fn redirect_compares_each_origin_and_never_restores_secrets() {
        use reqwest::{header::HeaderMap, Method, StatusCode, Url};
        let u = |s| Url::parse(s).unwrap();
        let a = u("https://example.invalid/start");
        let b = u("https://example.invalid:444/next");
        let mut h = HeaderMap::new();
        h.insert("x-api-key", "fixture".parse().unwrap());
        let mut body = Some("fixture".to_string());
        let mut method = Method::POST;
        let mut hop = |from: &Url, to: &Url, status| {
            redirect_request(from, to, status, &mut method, &mut h, &mut body)?;
            Ok::<_, SparkHostDispatchError>((method.clone(), h.len(), body.is_some()))
        };
        assert_eq!(
            hop(
                &a,
                &u("https://example.invalid:443/next"),
                StatusCode::TEMPORARY_REDIRECT
            )
            .unwrap(),
            (Method::POST, 1, true)
        );
        assert_eq!(
            hop(&a, &b, StatusCode::TEMPORARY_REDIRECT).unwrap(),
            (Method::POST, 0, false)
        );
        assert_eq!(
            hop(&b, &a, StatusCode::SEE_OTHER).unwrap(),
            (Method::GET, 0, false)
        );
        assert!(hop(&a, &u("http://example.invalid/"), StatusCode::FOUND).is_err());

        for (to, status, expected) in [
            (
                "https://other.invalid/",
                StatusCode::PERMANENT_REDIRECT,
                Method::POST,
            ),
            (
                "http://example.invalid/next",
                StatusCode::FOUND,
                Method::GET,
            ),
        ] {
            let mut h = HeaderMap::new();
            h.insert("authorization", "fixture".parse().unwrap());
            let mut b = Some("payload".to_owned());
            let mut m = Method::POST;
            redirect_request(
                &u("http://example.invalid/"),
                &u(to),
                status,
                &mut m,
                &mut h,
                &mut b,
            )
            .unwrap();
            assert_eq!(m, expected);
            assert!(b.is_none());
        }
    }

    #[test]
    fn approved_program_is_resolved_by_the_host_not_the_caller() {
        let dirs = trusted_program_dirs();
        let allow = vec!["git".into()];
        let installed = resolve_shell_program(&allow, "git", &dirs).unwrap();
        assert!(installed.is_absolute());
        let dir = tempfile::tempdir().unwrap();
        let lookalike = dir
            .path()
            .join(if cfg!(windows) { "git.exe" } else { "git" });
        std::fs::write(&lookalike, "inert fixture").unwrap();
        assert!(resolve_shell_program(&allow, lookalike.to_str().unwrap(), &dirs).is_err());
        assert!(resolve_shell_program(&allow, "not-approved", &dirs).is_err());
        let plan = plan_shell_host_call(
            "exec",
            &json!({"command":"git status 'two words'"}),
            None,
            dir.path(),
        )
        .unwrap();
        assert_eq!(plan.argv.unwrap(), vec!["git", "status", "two words"]);
    }

    #[test]
    fn command_basename_allows_windows_git_executable_paths() {
        assert_eq!(
            command_basename_for_allowlist(r"C:\Program Files\Git\cmd\git.exe"),
            "git"
        );
        assert_eq!(command_basename_for_allowlist("git.exe"), "git");
        assert_eq!(command_basename_for_allowlist("/usr/bin/git"), "git");
    }

    #[tokio::test]
    async fn network_validation_denies_empty_allowlists_and_url_credentials() {
        let public = reqwest::Url::parse("https://example.com/data").unwrap();
        assert!(validate_network_target(&public, &[]).await.is_err());
        let credentialed = reqwest::Url::parse("https://user:secret@example.com/data").unwrap();
        assert!(
            validate_network_target(&credentialed, &["example.com".to_string()])
                .await
                .is_err()
        );
    }

    #[test]
    fn ssrf_filter_blocks_local_private_link_local_and_mapped_addresses() {
        for address in [
            "127.0.0.1",
            "10.0.0.1",
            "100.64.0.1",
            "169.254.169.254",
            "192.168.1.1",
            "224.0.0.1",
            "::1",
            "fe80::1",
            "fc00::1",
            "::ffff:127.0.0.1",
        ] {
            assert!(
                is_private_network_address(address.parse().unwrap()),
                "{address} should be denied"
            );
        }
        assert!(!is_private_network_address("1.1.1.1".parse().unwrap()));
        assert!(!is_private_network_address(
            "2606:4700:4700::1111".parse().unwrap()
        ));
    }

    #[test]
    fn ssrf_filter_allows_tun_proxy_fake_ip_range() {
        // TUN proxies commonly synthesize DNS records from RFC 2544's
        // benchmarking block. The request still has to pass the Spark domain
        // allowlist and remains pinned to the resolved address with the
        // original hostname used for TLS.
        assert!(!is_private_network_address("198.18.0.108".parse().unwrap()));
        assert!(!is_private_network_address(
            "198.19.255.254".parse().unwrap()
        ));
    }

    #[tokio::test]
    async fn host_shell_timeout_terminates_descendant_even_after_leader_exits() {
        use crate::process::fixture;
        let dir = fixture::directory("orphan");
        let exe = std::env::current_exe().unwrap();
        let basename = command_basename_for_allowlist(exe.to_str().unwrap());
        let policy = json!({ "shell": { "allow": [basename] } });
        let err = dispatch_shell_in(
            &policy,
            dir.path(),
            None,
            "exec",
            &json!({
                "args": [exe, "--exact", fixture::CASE], "timeout": 2000,
            }),
            &[exe.parent().unwrap().to_owned()],
        )
        .await
        .unwrap_err();
        assert!(err.message().contains("timed out"), "{err}");
        fixture::assert_stopped(dir.path()).await;
    }

    #[tokio::test]
    async fn host_shell_exec_runs_git_with_workspace_cwd() {
        let temp_repo = std::env::temp_dir().join(format!(
            "flint-spark-git-test-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&temp_repo).expect("create temp git workspace");
        let init_status = std::process::Command::new("git")
            .arg("init")
            .current_dir(&temp_repo)
            .status()
            .expect("run git init in temp workspace");
        assert!(init_status.success(), "git init must succeed");
        let workspace_dir = temp_repo.as_path();
        let perms = SparkPermissions {
            shell: Some(ShellPermissions {
                allow: Some(vec!["git".to_string()]),
            }),
            ..Default::default()
        };

        let result = dispatch_host(
            &perms,
            "builtin-coding-selfie",
            workspace_dir,
            Some(workspace_dir),
            &[],
            "shell.exec",
            json!({
                "args": ["git", "rev-parse", "--is-inside-work-tree"],
                "cwd": workspace_dir.to_string_lossy(),
                "timeout": 8000,
            }),
        )
        .await
        .expect("git rev-parse should run in the repository workspace");

        let _ = std::fs::remove_dir_all(&temp_repo);

        assert_eq!(
            result
                .get("stdout")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim(),
            "true"
        );
    }

    #[tokio::test]
    async fn security_shell_exec_rejects_cwd_outside_permitted_roots() {
        let allowed = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let dirs = trusted_program_dirs();
        let policy = json!({ "shell": { "allow": ["git"] } });

        let err = dispatch_shell_in(
            &policy,
            allowed.path(),
            None,
            "exec",
            &json!({
                "args": ["git", "status"],
                "cwd": outside.path().to_string_lossy(),
            }),
            &dirs,
        )
        .await
        .unwrap_err();
        assert!(
            err.message().contains("outside permitted") || err.message().contains("traversal"),
            "{err}"
        );

        let traversal_cwd = format!("{}/../{}", allowed.path().display(), outside.path().file_name().unwrap().to_string_lossy());
        let err = dispatch_shell_in(
            &policy,
            allowed.path(),
            None,
            "exec",
            &json!({
                "args": ["git", "status"],
                "cwd": traversal_cwd,
            }),
            &dirs,
        )
        .await
        .unwrap_err();
        assert!(err.message().contains("traversal"), "{err}");

        // Relative cwd resolves against workspace/app_data_dir (never daemon CWD).
        let nested = allowed.path().join("sub");
        std::fs::create_dir_all(&nested).unwrap();
        let resolved = resolve_shell_cwd(
            Path::new("sub"),
            &policy,
            allowed.path(),
            Some(allowed.path()),
        )
        .expect("relative sub directory under workspace should resolve");
        assert_eq!(resolved, dunce::canonicalize(&nested).unwrap());
        assert!(
            !resolved.to_string_lossy().starts_with(r"\\?\"),
            "dunce::canonicalize must avoid verbatim prefix for ordinary paths"
        );

        // Uncreated default app_data_dir under an existing parent is materialized cleanly.
        let fresh_app_data = allowed.path().join("fresh-app-data");
        let resolved_fresh =
            resolve_shell_cwd(&fresh_app_data, &policy, &fresh_app_data, None)
                .expect("fresh app_data_dir under valid parent should succeed");
        assert_eq!(resolved_fresh, dunce::canonicalize(&fresh_app_data).unwrap());
    }
}

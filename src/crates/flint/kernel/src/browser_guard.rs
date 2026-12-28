//! Owned Windows automation trees. No process/name/command-line scavenger: a Job
//! capability is acquired at spawn, never reconstructed from a stale PID.
#![cfg_attr(not(any(windows, test)), allow(dead_code))]
use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

const SLOTS: usize = 3;
const IDLE: Duration = Duration::from_secs(180);
const MARK: &str = "flint.browser.v1";

/// The MCP process talks directly to the BiDi port. Config polling is not
/// activity, so use the last successful send on this exact loopback port.
pub fn recent_bidi(home: &Path, port: Option<u16>, ttl: u64) -> bool {
    let Some(port) = port else { return false };
    let path = home.join(format!("wisp-live-{port}"));
    plain(&path, false) && fs::metadata(path).and_then(|m| m.modified()).ok()
        .and_then(|t| t.elapsed().ok()).is_some_and(|age| age.as_secs() < ttl)
}

fn plain(path: &Path, dir: bool) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else { return false };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 { return false; } // reparse point
    }
    if dir { meta.is_dir() } else { meta.is_file() }
}

fn directory(path: &Path) -> io::Result<()> {
    if let Err(e) = fs::create_dir(path) {
        if e.kind() != io::ErrorKind::AlreadyExists { return Err(e); }
    }
    if !plain(path, true) { return Err(io::Error::other("unsafe browser directory")); }
    Ok(())
}

struct Lease(File);

impl Drop for Lease {
    fn drop(&mut self) {
        // Explicitly release before closing. A concurrent fork may still own
        // the same file description until exec, delaying last-close unlock.
        let _ = fs2::FileExt::unlock(&self.0);
    }
}

fn locked(path: &Path) -> io::Result<Lease> {
    if path.try_exists()? && !plain(path, false) {
        return Err(io::Error::other("unsafe lock file"));
    }
    let file = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(path)?;
    fs2::FileExt::try_lock_exclusive(&file)?;
    Ok(Lease(file))
}

/// Only remove this slot's private ephemeral subtree, not user profiles,
/// AGENT_BROWSER_HOME or pre-upgrade, unowned %TEMP%/agent-browser-chrome-*.
fn sweep(slot: &Path) -> io::Result<()> {
    let scratch = slot.join("scratch");
    if !scratch.try_exists()? { return Ok(()); }
    let mark = slot.join(MARK);
    if !plain(&mark, false) || fs::read(&mark)? != MARK.as_bytes() || !plain(&scratch, true) {
        return Err(io::Error::other("unowned browser scratch"));
    }
    // std::fs does not traverse symlinks or directory junctions on removal.
    fs::remove_dir_all(scratch)
}

struct Slot {
    path: PathBuf,
    index: usize,
    _lock: Lease,
    retained: bool,
}

impl Slot {
    fn acquire(root: &Path, index: usize) -> io::Result<Self> {
        directory(root)?;
        let path = root.join(index.to_string());
        directory(&path)?;
        let lock = locked(&path.join("owner.lock"))?;
        Ok(Self { path, index, _lock: lock, retained: true })
    }

    fn prepare(&mut self) -> io::Result<()> {
        let path = &self.path;
        sweep(path)?;
        let mark = path.join(MARK);
        if !mark.try_exists()? {
            use std::io::Write;
            File::create_new(&mark)?.write_all(MARK.as_bytes())?;
        } else if !plain(&mark, false) || fs::read(&mark)? != MARK.as_bytes() {
            return Err(io::Error::other("invalid browser owner marker"));
        }
        fs::create_dir(path.join("scratch"))?;
        self.retained = false;
        Ok(())
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        if self.retained { return; }
        // Windows may still be releasing profile handles. Keep the marker on
        // failure: the next startup/claim retries under the same exclusive lock.
        for _ in 0..5 {
            if sweep(&self.path).is_ok() { break; }
            std::thread::sleep(Duration::from_millis(40));
        }
    }
}

fn startup(root: &Path, live: impl Fn(&Slot) -> bool) {
    if !plain(root, true) { return; }
    for n in 0..SLOTS {
        if !plain(&root.join(n.to_string()), true) { continue; }
        if let Ok(slot) = Slot::acquire(root, n) {
            if !live(&slot) { let _ = sweep(&slot.path); }
        }
    }
}

/// Limit the one-shot shell policy to explicit browser executables with
/// automation flags, not arbitrary mentions in searches or GUI file opens.
pub(crate) fn automation_command(command: &str) -> bool {
    use std::sync::LazyLock;
    static LAUNCH: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(concat!(
        r"(?im)(?:^|[;&|\n(])\s*(?:&\s*|(?:nohup|exec|command)\s+)?",
        r"(?:start-process\s+(?:(?:-nonewwindow|-wait|-passthru|-filepath|-windowstyle\s+\w+)\s+)*|npx(?:\.cmd)?\s+(?:(?:--yes|-y)\s+)?)?",
        r#"(?:["'](?:[^"'\n]*[/\\])?|[^\s;|&"']*[/\\])?"#,
        r#"(?:(agent-browser(?:-win32-\w+)?)(?:\.exe|\.cmd)?|(chrome-headless-shell|chrome|chromium|msedge)(?:\.exe)?)["']?(?:[ \t]+|$)"#,
    )).expect("browser launch regex"));
    static FLAGS: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(
        r#"(?i)(?:^|[\s,'"])(?:--headless\b|--remote-debugging-port(?:=|\s+)[0-9]+(?:[\s,'"]|$))"#
    ).expect("automation flags"));
    LAUNCH.captures_iter(command).any(|m| {
        let args = command[m.get(0).unwrap().end()..].split([';', '|', '&', '\n']).next().unwrap_or("").trim();
        if m.get(1).is_some() {
            // Exempt only pure metadata calls, not a command merely containing --help.
            let mut words = args.split_whitespace().filter(|s| *s != "--json");
            !matches!((words.next(), words.next()), (Some("--help" | "--version" | "-h" | "-V"), None))
        } else {
            m[2].eq_ignore_ascii_case("chrome-headless-shell") || FLAGS.is_match(args)
        }
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Operation { Run, Close, Status }

fn operation(args: &[std::ffi::OsString]) -> Operation {
    if args.len() == 1 && args[0] == "--flint-status" { return Operation::Status; }
    let mut tokens = args.iter();
    while let Some(arg) = tokens.next() {
        match arg.to_str() {
            Some("--session" | "--profile" | "--executable-path" | "--args" | "--proxy" |
                 "--proxy-bypass" | "--config" | "--headers" | "--user-agent" | "--state" |
                 "--extension" | "--timeout" | "--provider" | "--session-name" | "--download-path") => {
                tokens.next();
            }
            Some(s) if s.starts_with('-') => continue,
            Some("close") => return Operation::Close,
            _ => break, // 'tab close', 'fill ... close' etc. are not session close.
        }
    }
    Operation::Run
}

fn contention(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::WouldBlock || (cfg!(windows) && error.raw_os_error() == Some(33))
}

enum Admission {
    Available(Option<(Slot, bool)>),
    BusyStatus,
}

/// Retry only before starting any child. Never convert a locked or retired
/// generation into a successful close or an absent-session status.
fn admit(root: &Path, key: &str, token: &str, op: Operation, live: impl Fn(&Slot) -> bool,
         budget: Duration) -> io::Result<Admission> {
    let deadline = std::time::Instant::now() + budget;
    loop {
        match acquire_session(root, key, &live, op == Operation::Run) {
            Err(e) if op == Operation::Status && e.kind() == io::ErrorKind::ResourceBusy => {
                return Ok(Admission::BusyStatus);
            }
            Err(e) if contention(&e) || e.kind() == io::ErrorKind::ResourceBusy => {}
            Ok(Some((slot, true))) if slot.path.join("busy").try_exists()?
                || fs::read_to_string(slot.path.join("epoch")).ok().as_deref() != Some(token) => {
                drop(slot);
                if op == Operation::Status { return Ok(Admission::BusyStatus); }
            }
            result => return result.map(Admission::Available),
        }
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        if left.is_zero() {
            return Err(io::Error::new(io::ErrorKind::WouldBlock, "BROWSER_BUSY: browser slot in use or retiring"));
        }
        std::thread::sleep(left.min(Duration::from_millis(25)));
    }
}

fn reserve_shell(root: &Path, key: &str, live: impl Fn(&Slot) -> bool) -> io::Result<Slot> {
    for delay in [0, 20, 40, 80, 120, 160] {
        if delay > 0 { std::thread::sleep(Duration::from_millis(delay)); }
        match reserve(root, key, &live) {
            Ok((slot, _)) => return Ok(slot),
            Err(e) if contention(&e) => continue,
            Err(e) => return Err(e),
        }
    }
    Err(io::Error::new(io::ErrorKind::WouldBlock,
        format!("BROWSER_BUSY: 受管浏览器 {SLOTS} 个槽位已满或正在回收，请稍后重试")))
}

fn expired(idle: Duration, owner_alive: bool, daemon_alive: bool, unfinished: bool) -> bool {
    unfinished || !owner_alive || !daemon_alive || idle >= IDLE
}

fn session_key(scope: &str, session: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(format!("{scope}\0{session}")))
}

/// Serialized admission: never fall through to a fresh slot if a matching
/// session is in use. Reserve a generation before releasing the gate.
fn reserve(root: &Path, key: &str, live: impl Fn(&Slot) -> bool) -> io::Result<(Slot, bool)> {
    acquire_session(root, key, live, true)?.ok_or_else(|| io::Error::other("no browser slot"))
}

/// Passive queries and close requests must not launch a browser or claim
/// capacity, even when all other slots are occupied.
fn acquire_session(root: &Path, key: &str, live: impl Fn(&Slot) -> bool, launch: bool) -> io::Result<Option<(Slot, bool)>> {
    if !launch && !root.try_exists()? { return Ok(None); }
    directory(root)?;
    // Preserve existing production keys; normalize short caller labels only.
    let normalized;
    let key = if valid_key(key) { key } else {
        normalized = session_key("slot-v1", key);
        &normalized
    };
    let _gate = locked(&root.join("admission.lock"))?;
    let mut free = None;
    let mut unreadable = false;
    for n in 0..SLOTS {
        let path = root.join(n.to_string());
        let matches = match read_session(&path) {
            Ok(session) => session.as_deref() == Some(key),
            Err(error) => {
                tracing::warn!(slot = n, %error, "Skipping unreadable browser session");
                unreadable = true;
                continue;
            }
        };
        if matches {
            let slot = match Slot::acquire(root, n) {
                Err(e) if contention(&e) && !launch && path.join("busy").try_exists()? => {
                    return Err(io::Error::new(io::ErrorKind::ResourceBusy, "browser call in progress"));
                }
                result => result?,
            };
            if live(&slot) { return Ok(Some((slot, true))); }
            free = Some(slot);
            break;
        }
        if launch && free.is_none() {
            if let Ok(slot) = Slot::acquire(root, n) {
                if !live(&slot) { free = Some(slot); }
            }
        }
    }
    if !launch {
        if unreadable { return Err(io::Error::other("browser session ownership unavailable")); }
        return Ok(None);
    }
    let mut slot = free.ok_or_else(|| io::Error::new(io::ErrorKind::WouldBlock, "browser capacity reached"))?;
    slot.prepare()?;
    slot.record("session", key)?;
    // A crash can leave a prior generation's busy/touch records. Nothing
    // from a retired generation is evidence of life for a new launch.
    clean_ready(&slot.path)?;
    for leaf in ["busy", "touch", "generation", "epoch"] {
        let path = slot.path.join(leaf);
        if path.try_exists()? { fs::remove_file(path)?; }
    }
    Ok(Some((slot, false)))
}

/// Retry ERROR_MORE_DATA even when the second snapshot grew again. The
/// Win32 adapter returns None only for an incomplete process list.
fn job_members(mut query: impl FnMut(usize) -> io::Result<Option<Vec<usize>>>) -> io::Result<Vec<usize>> {
    let mut capacity = 256;
    while capacity <= 1_048_576 {
        if let Some(ids) = query(capacity)? { return Ok(ids); }
        capacity *= 2;
    }
    Err(io::Error::other("invalid Job process count"))
}

struct ReadyFile(PathBuf);
impl Drop for ReadyFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn valid_key(key: &str) -> bool {
    matches!(key.len(), 32 | 64) && key.bytes().all(|c| c.is_ascii_hexdigit())
}

fn read_session(path: &Path) -> io::Result<Option<String>> {
    if !path.try_exists()? { return Ok(None); }
    if !plain(path, true) { return Err(io::Error::other("unsafe slot")); }
    let file = path.join("session");
    match fs::symlink_metadata(&file) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
        Ok(_) => {}
    }
    if !plain(&file, false) || fs::metadata(&file)?.len() > 128 {
        return Err(io::Error::other("invalid session file"));
    }
    let key = fs::read_to_string(file)?;
    // Production keys are SHA-256 session digests or UUIDs for one-shot shells.
    if !valid_key(&key) {
        return Err(io::Error::other("invalid session record"));
    }
    Ok(Some(key))
}

// Called under the slot lock, only after verifying ownership and no live Job.
fn clean_ready(path: &Path) -> io::Result<()> {
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        if entry.file_name().to_str().and_then(|s| s.strip_prefix("ready-"))
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok()) && plain(&entry.path(), false) {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

impl Slot {
    fn record(&self, file: &str, value: &str) -> io::Result<()> {
        use std::io::Write;
        let path = self.path.join(file);
        if path.try_exists()? { fs::remove_file(&path)?; }
        File::create_new(path)?.write_all(value.as_bytes())
    }
}

#[cfg(test)]
mod tests;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;

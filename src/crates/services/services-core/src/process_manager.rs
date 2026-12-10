//! Hidden process creation and explicit host-lifetime containment.
//!
//! Host containment belongs to long-lived CLI/SDK services. Graceful cleanup
//! only closes managed child trees; it must never close a Job containing the
//! calling host before an updater, restart, or shutdown can finish.

use crate::process_tree::ProcessTreeChild;
use std::io;
#[cfg(any(target_os = "macos", target_os = "linux"))]
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
#[cfg(windows)]
use std::sync::LazyLock;
#[cfg(any(target_os = "macos", target_os = "linux"))]
use std::sync::OnceLock;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command as TokioCommand;
use tokio::task::JoinSet;

#[cfg(windows)]
use log::warn;

#[cfg(windows)]
use std::sync::{Arc, Mutex};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
use win32job::Job;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;
#[cfg(windows)]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x00000200;
#[cfg(windows)]
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x01000000;

#[cfg(windows)]
static GLOBAL_PROCESS_MANAGER: LazyLock<ProcessManager> = LazyLock::new(ProcessManager::new);

pub struct ProcessManager {
    #[cfg(windows)]
    job: Arc<Mutex<Option<Job>>>,
}

impl ProcessManager {
    #[cfg(windows)]
    fn new() -> Self {
        let manager = Self {
            #[cfg(windows)]
            job: Arc::new(Mutex::new(None)),
        };

        #[cfg(windows)]
        {
            if let Err(e) = manager.initialize_job() {
                warn!("Failed to initialize Windows Job object: {}", e);
            }
        }

        manager
    }

    #[cfg(windows)]
    fn initialize_job(&self) -> Result<(), Box<dyn std::error::Error>> {
        use win32job::{ExtendedLimitInfo, Job};

        let job = Job::create()?;

        // Terminate all child processes when the Job closes
        let mut info = ExtendedLimitInfo::new();
        info.limit_kill_on_job_close();
        job.set_extended_limit_info(&info)?;
        allow_explicit_job_breakaway(&job)?;

        // Assign current process to Job so child processes inherit automatically
        job.assign_current_process()?;

        let mut job_guard = self.job.lock().map_err(|e| {
            std::io::Error::other(format!("Failed to lock process manager job mutex: {}", e))
        })?;
        *job_guard = Some(job);

        Ok(())
    }

    pub fn cleanup_all(&self) {
        crate::process_tree::cleanup_all_process_trees();
    }
}

#[cfg(windows)]
fn allow_explicit_job_breakaway(job: &Job) -> Result<(), Box<dyn std::error::Error>> {
    use std::ffi::c_void;
    use std::mem::size_of;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::JobObjects::{
        JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
    };

    let handle = HANDLE(job.handle() as *mut c_void);
    let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    // SAFETY: `job` owns a live Job handle and `info` is a correctly sized,
    // writable buffer for the requested information class.
    unsafe {
        QueryInformationJobObject(
            Some(handle),
            JobObjectExtendedLimitInformation,
            &mut info as *mut _ as *mut c_void,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            None,
        )?;
    }
    info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_BREAKAWAY_OK;
    // SAFETY: the same live Job handle and initialized information buffer are
    // passed with their exact byte size.
    unsafe {
        SetInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const c_void,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )?;
    }
    Ok(())
}

/// Create synchronous Command (Windows automatically adds CREATE_NO_WINDOW)
pub fn create_command<S: AsRef<std::ffi::OsStr>>(program: S) -> Command {
    let cmd = Command::new(program.as_ref());

    #[cfg(windows)]
    {
        let mut cmd = cmd;
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    }

    #[cfg(not(windows))]
    cmd
}

/// Create Tokio async Command.
///
/// Windows adds `CREATE_NO_WINDOW`. macOS and Linux also apply the merged
/// `PATH` described on [`apply_cached_platform_path`], because spawned tools
/// (`npx`, `node`, `uvx`, hook scripts) must resolve the same way they do in a
/// terminal. The synchronous [`create_command`] keeps the process `PATH`
/// unchanged.
pub fn create_tokio_command<S: AsRef<std::ffi::OsStr>>(program: S) -> TokioCommand {
    let cmd = TokioCommand::new(program.as_ref());

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let mut cmd = cmd;
        apply_cached_platform_path(&mut cmd);
        cmd
    }

    #[cfg(windows)]
    {
        let mut cmd = cmd;
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    cmd
}

/// Run a non-interactive command, capturing both byte streams and the direct
/// child's exit status (including nonzero exits). All output is kept in memory.
/// The deadline covers spawn, exit and EOF on both pipes, even if descendants
/// keep writing after the direct child exits. The builder is configured for
/// managed spawning; use a fresh one for unmanaged spawns.
///
/// On expiry, terminate the managed tree and reap the child before reporting
/// `TimedOut`. Dropping the future also kills the tree via [`ProcessTreeChild`].
/// On Unix the boundary is a process group, not descendants that leave it.
pub async fn managed_command_output(
    command: &mut TokioCommand,
    timeout: Duration,
) -> io::Result<Output> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let started = tokio::time::Instant::now();
    let mut tree = ProcessTreeChild::spawn(command).await?;
    let remaining = timeout.saturating_sub(started.elapsed());
    let error = match tokio::time::timeout(remaining, collect_output(&mut tree)).await {
        // Tokio prefers a ready result even if spawn already spent the budget.
        Ok(Ok(output)) if started.elapsed() < timeout => return Ok(output),
        Ok(Err(error)) => error,
        _ => io::ErrorKind::TimedOut.into(),
    };
    tree.terminate(Duration::ZERO).await?;
    Err(error)
}

async fn collect_output(tree: &mut ProcessTreeChild) -> io::Result<Output> {
    async fn read_pipe(mut pipe: impl AsyncRead + Unpin) -> io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        pipe.read_to_end(&mut bytes).await?;
        Ok(bytes)
    }

    let stdout = tree
        .take_stdout()
        .ok_or_else(|| io::Error::other("missing managed stdout pipe"))?;
    let stderr = tree
        .take_stderr()
        .ok_or_else(|| io::Error::other("missing managed stderr pipe"))?;

    // Dropping the set aborts both readers on timeout, I/O error or cancellation.
    let mut readers = JoinSet::new();
    let stdout_id = readers.spawn(read_pipe(stdout)).id();
    readers.spawn(read_pipe(stderr));
    let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
    while let Some(reader) = readers.join_next_with_id().await {
        let (id, bytes) = reader?;
        if id == stdout_id {
            stdout = bytes?;
        } else {
            stderr = bytes?;
        }
    }
    // Reap last: the Unix group leader's PID stays reserved while we drain.
    Ok(Output {
        status: tree.wait().await?,
        stdout,
        stderr,
    })
}

/// Create a command that must survive the current GUI process exiting.
///
/// This is reserved for signed, product-owned process handoffs such as the
/// offline Data Migrator and the trusted main-app restart. Callers must resolve
/// the executable from an authenticated installation boundary; this helper
/// only supplies lifecycle and no-console-window behavior.
pub fn create_detached_command<S: AsRef<std::ffi::OsStr>>(program: S) -> Command {
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut command = create_handoff_command(program);

    #[cfg(windows)]
    command.creation_flags(detached_creation_flags());

    command
}

/// Create a hidden Windows handoff process group without requesting Job
/// breakaway.
///
/// The child keeps the caller's Job association when one exists. This is a
/// development-only fallback for hosts whose outer Job rejects explicit
/// breakaway; callers must not treat it as equivalent to a detached handoff.
#[cfg(windows)]
pub fn create_inherited_job_process_group_command<S: AsRef<std::ffi::OsStr>>(
    program: S,
) -> Command {
    let mut command = create_handoff_command(program);
    command.creation_flags(inherited_job_process_group_creation_flags());
    command
}

fn create_handoff_command<S: AsRef<std::ffi::OsStr>>(program: S) -> Command {
    let mut command = Command::new(program.as_ref());
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
}

#[cfg(windows)]
const fn detached_creation_flags() -> u32 {
    CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB
}

#[cfg(windows)]
const fn inherited_job_process_group_creation_flags() -> u32 {
    CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
}

/// Applies the cached merged `PATH` that recovers directories a GUI launch
/// loses: macOS Finder launches and Linux `.desktop` launches both start with
/// the session `PATH` instead of a login shell's.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn apply_cached_platform_path(cmd: &mut TokioCommand) {
    if let Some(path) = cached_platform_path_env() {
        cmd.env("PATH", path);
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn cached_platform_path_env() -> Option<&'static std::ffi::OsString> {
    static PLATFORM_PATH_ENV: OnceLock<Option<std::ffi::OsString>> = OnceLock::new();
    PLATFORM_PATH_ENV
        .get_or_init(build_platform_path_env)
        .as_ref()
}

/// Merged `PATH` that [`create_tokio_command`] applies to its children.
///
/// Callers that spawn a process themselves (hook handlers, non-interactive
/// shells built outside this module) use this so their children resolve the
/// same executables a terminal does.
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn platform_path_env() -> Option<std::ffi::OsString> {
    cached_platform_path_env().cloned()
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn build_platform_path_env() -> Option<std::ffi::OsString> {
    merge_path_env(
        std::env::var_os("PATH"),
        crate::system::platform_path_entries(),
    )
}

/// Merges the process `PATH` with platform entries: process entries keep their
/// order and win, platform entries only fill the gaps.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn merge_path_env(
    existing_path: Option<std::ffi::OsString>,
    platform_entries: Vec<PathBuf>,
) -> Option<std::ffi::OsString> {
    let mut entries = Vec::new();
    if let Some(path) = existing_path {
        entries.extend(std::env::split_paths(&path));
    }
    entries.extend(platform_entries);

    if entries.is_empty() {
        return None;
    }

    let mut merged = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for path in entries {
        if path.as_os_str().is_empty() {
            continue;
        }
        let key = path.to_string_lossy().to_string();
        if seen.insert(key) {
            merged.push(path);
        }
    }

    if merged.is_empty() {
        // Never hand a child an empty PATH: an empty override resolves nothing,
        // while leaving PATH untouched keeps the inherited environment usable.
        return None;
    }

    std::env::join_paths(merged).ok()
}

/// Stop managed child trees without creating or closing host containment.
/// Safe to call repeatedly, including when no child process was ever started.
pub fn cleanup_all_processes() {
    // Accessing the lazy host manager here would assign this process to a Job
    // for the first time during Desktop exit. Keep that initialization exclusive
    // to contain_current_process_tree(), and keep its handle alive until exit.
    crate::process_tree::cleanup_all_process_trees();
}

/// Keep descendants of a long-lived service in the process-wide Job until the
/// host exits. This lifetime guard is independent of managed-child cleanup.
pub fn contain_current_process_tree() -> std::io::Result<()> {
    #[cfg(windows)]
    if GLOBAL_PROCESS_MANAGER
        .job
        .lock()
        .map_err(|error| std::io::Error::other(error.to_string()))?
        .is_none()
    {
        return Err(std::io::Error::other("Windows process Job is unavailable"));
    }
    Ok(())
}

#[cfg(test)]
mod managed_output_tests {
    use super::{
        create_command, managed_command_output, Command, Duration, Output, Stdio, TokioCommand,
    };
    use std::fs::{self, File, TryLockError};
    use std::io::{self, Read, Write};
    use std::path::{Path, PathBuf};

    const ROLE: &str = "FLINT_MANAGED_OUTPUT_TEST_ROLE";
    const DIRECTORY: &str = "FLINT_MANAGED_OUTPUT_TEST_DIRECTORY";
    const BUDGET: Duration = Duration::from_secs(5);
    const PAYLOAD: usize = 256 * 1024;

    fn fill_pipe(mut pipe: impl Write, byte: u8) {
        let block = [byte; 8192];
        for _ in 0..PAYLOAD / block.len() {
            pipe.write_all(&block).unwrap();
        }
        pipe.flush().unwrap();
    }

    fn fixture_command(directory: &Path, role: &str) -> Command {
        let mut command = create_command(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                "process_manager::managed_output_tests::fixture",
                "--nocapture",
            ])
            .env(ROLE, role)
            .env(DIRECTORY, directory);
        command
    }

    #[test]
    fn fixture() {
        let Ok(role) = std::env::var(ROLE) else {
            return;
        };
        let directory = PathBuf::from(std::env::var_os(DIRECTORY).unwrap());
        let lock_path = directory.join("lifetime");
        if let Some(grandchild) = role.strip_prefix("spawn-") {
            let gate = File::create(&lock_path).unwrap();
            gate.lock().unwrap();
            let _child = fixture_command(&directory, grandchild).spawn().unwrap();
            // A wait-before-read implementation cannot even reach parent exit.
            fill_pipe(io::stderr().lock(), 0xfd);
            std::process::exit(23);
        }

        // Do not write until the parent's exit has released its lock. Hold
        // the same lock until death so the test need not guess at PID reuse
        // or depend on init promptly reaping orphaned Unix zombies.
        let lifetime = File::options().write(true).open(lock_path).unwrap();
        lifetime.lock().unwrap();
        assert_eq!(io::stdin().read(&mut [0]).unwrap(), 0);
        fill_pipe(io::stdout().lock(), 0xfe);
        fill_pipe(io::stderr().lock(), 0xff);
        if role == "hold" {
            fs::write(directory.join("drained"), b"ready").unwrap();
            // No more writes: closing a pipe alone cannot end this process.
            std::thread::sleep(Duration::from_secs(60));
        } else {
            assert_eq!(role, "finish");
        }
        std::process::exit(0);
    }

    async fn run(command: &mut TokioCommand) -> io::Result<Output> {
        tokio::time::timeout(BUDGET * 2, managed_command_output(command, BUDGET))
            .await
            .expect("managed output hung beyond the deadline")
    }

    #[tokio::test]
    async fn captures_both_pipes_after_parent_exit_and_preserves_status() {
        let directory = tempfile::tempdir().unwrap();
        let input = directory.path().join("input");
        fs::write(&input, b"must not be inherited").unwrap();
        let mut command = TokioCommand::from(fixture_command(directory.path(), "spawn-finish"));
        command
            .stdin(File::open(input).unwrap())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        let output = run(&mut command).await.unwrap();
        assert_eq!(output.status.code(), Some(23));
        // Ignore the test harness banner; check the binary payload without copying it.
        assert_eq!(
            output.stdout.iter().filter(|&&b| b == 0xfe).count(),
            PAYLOAD
        );
        assert_eq!(
            output.stderr.iter().filter(|&&b| b == 0xff).count(),
            PAYLOAD
        );
    }

    async fn wait_until(message: &str, mut ready: impl FnMut() -> bool) {
        tokio::time::timeout(BUDGET, async {
            while !ready() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect(message);
    }

    async fn assert_grandchild_exited(directory: &Path) {
        assert!(
            directory.join("drained").is_file(),
            "grandchild did not finish both writes"
        );
        let lifetime = File::open(directory.join("lifetime")).unwrap();
        wait_until("grandchild survived tree cleanup", || {
            match lifetime.try_lock_shared() {
                Ok(()) => true,
                Err(TryLockError::WouldBlock) => false,
                Err(error) => panic!("cannot check grandchild lifetime: {error}"),
            }
        })
        .await;
    }

    #[tokio::test]
    async fn deadline_kills_grandchild_holding_full_output_streams_open() {
        let directory = tempfile::tempdir().unwrap();
        let mut command = TokioCommand::from(fixture_command(directory.path(), "spawn-hold"));
        let error = run(&mut command).await.err().expect("expected timeout");
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert_grandchild_exited(directory.path()).await;
    }

    #[tokio::test]
    async fn dropping_capture_kills_pipe_holding_grandchild() {
        let directory = tempfile::tempdir().unwrap();
        let mut command = TokioCommand::from(fixture_command(directory.path(), "spawn-hold"));
        let drained = directory.path().join("drained");
        tokio::select! {
            _ = managed_command_output(&mut command, Duration::from_secs(60)) =>
                panic!("returned while grandchild held the pipes"),
            _ = wait_until("grandchild never drained", || drained.is_file()) => {}
        }
        assert_grandchild_exited(directory.path()).await;
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn detached_handoff_is_hidden_and_can_leave_the_process_job() {
        let flags = detached_creation_flags();
        assert_ne!(flags & CREATE_NO_WINDOW, 0);
        assert_ne!(flags & CREATE_NEW_PROCESS_GROUP, 0);
        assert_ne!(flags & CREATE_BREAKAWAY_FROM_JOB, 0);
    }

    #[test]
    fn inherited_job_handoff_is_hidden_without_requesting_breakaway() {
        let flags = inherited_job_process_group_creation_flags();
        assert_ne!(flags & CREATE_NO_WINDOW, 0);
        assert_ne!(flags & CREATE_NEW_PROCESS_GROUP, 0);
        assert_eq!(flags & CREATE_BREAKAWAY_FROM_JOB, 0);
    }
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
mod platform_path_tests {
    use super::merge_path_env;
    use std::ffi::OsString;
    use std::path::PathBuf;

    fn merged(existing: &str, extra: &[&str]) -> Vec<PathBuf> {
        let value = merge_path_env(
            Some(OsString::from(existing)),
            extra.iter().map(PathBuf::from).collect(),
        )
        .expect("merged PATH");
        std::env::split_paths(&value).collect()
    }

    #[test]
    fn process_entries_keep_their_order_and_platform_entries_only_fill_gaps() {
        let entries = merged(
            "/usr/bin:/opt/custom:/usr/bin",
            &["/usr/local/bin", "/opt/custom", "/usr/bin"],
        );

        assert_eq!(
            entries,
            vec![
                PathBuf::from("/usr/bin"),
                PathBuf::from("/opt/custom"),
                PathBuf::from("/usr/local/bin"),
            ]
        );
    }

    #[test]
    fn an_empty_process_path_still_yields_platform_entries() {
        assert_eq!(
            merged("", &["/usr/local/bin"]),
            vec![PathBuf::from("/usr/local/bin")]
        );
    }

    #[test]
    fn nothing_to_merge_keeps_the_process_path_untouched() {
        assert!(merge_path_env(None, Vec::new()).is_none());
        assert!(merge_path_env(Some(OsString::from("")), Vec::new()).is_none());
    }
}

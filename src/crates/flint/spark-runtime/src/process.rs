//! Background child-process helpers (suppressing console flash on Windows).

use std::ffi::OsStr;
use std::io;
use std::process::{Output, Stdio};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{Child, Command};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub(crate) fn create_tokio_command(program: impl AsRef<OsStr>) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(program);
    cmd.kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Owns the child and its Unix process group or Windows Job. On Unix the
/// unreaped leader pins the PGID, even if descendants keep its pipes open.
pub(crate) struct ProcessTree {
    child: Option<Child>,
    #[cfg(windows)]
    job: windows::Job,
}

impl ProcessTree {
    pub(crate) fn spawn(cmd: &mut Command) -> io::Result<Self> {
        cmd.kill_on_drop(true);
        #[cfg(unix)]
        cmd.process_group(0);
        #[cfg(windows)]
        let job = {
            const CREATE_SUSPENDED: u32 = 0x0000_0004;
            cmd.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
            windows::Job::new()?
        };

        let tree = Self {
            child: Some(cmd.spawn()?),
            #[cfg(windows)]
            job,
        };
        // Fail closed: on assignment/resume failure the guard kills and reaps
        // the suspended child. User code never runs outside the Job.
        #[cfg(windows)]
        tree.job.attach_and_resume(tree.child.as_ref().unwrap())?;
        Ok(tree)
    }

    pub(crate) fn child_mut(&mut self) -> &mut Child {
        self.child.as_mut().expect("owned until reaped")
    }

    fn signal_tree(&self) -> io::Result<()> {
        #[cfg(unix)]
        if let Some(pid) = self.child.as_ref().and_then(Child::id) {
            unsafe extern "C" {
                fn killpg(pgrp: std::ffi::c_int, sig: std::ffi::c_int) -> std::ffi::c_int;
            }
            // SAFETY: our unreaped child leads this group (process_group(0)).
            if unsafe { killpg(pid as _, 9 /* SIGKILL */) } == -1 {
                let err = io::Error::last_os_error();
                if err.raw_os_error() != Some(3 /* ESRCH: already empty */) {
                    return Err(err);
                }
            }
        }
        #[cfg(windows)]
        self.job.terminate()?;
        Ok(())
    }

    pub(crate) async fn terminate(mut self) -> io::Result<()> {
        let signalled = self.signal_tree();
        let child = self.child_mut();
        let _ = child.start_kill();
        child.wait().await?;
        self.child.take();
        signalled
    }
}

impl Drop for ProcessTree {
    fn drop(&mut self) {
        if self.child.is_none() {
            return; // completed normally or already terminated and reaped
        }
        if let Err(err) = self.signal_tree() {
            log::warn!("Could not stop Spark process tree: {err}");
        }
        let mut child = self.child.take().unwrap();
        let _ = child.start_kill(); // also covers failure to assign a suspended child
        if !matches!(child.try_wait(), Ok(Some(_))) {
            // A dropped future cannot await. Signal synchronously, then reap;
            // Tokio's kill-on-drop orphan queue is the runtime-shutdown fallback.
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(async move {
                    let _ = child.wait().await;
                });
            }
        }
    }
}

async fn collect_pipe(mut pipe: impl AsyncRead + Unpin, limit: Option<u64>) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    (&mut pipe)
        .take(limit.unwrap_or(u64::MAX))
        .read_to_end(&mut bytes)
        .await?;
    // Drain even after reaching the diagnostics limit. Closing the pipe early
    // could change the exit status of an otherwise successful installation.
    if tokio::io::copy(&mut pipe, &mut tokio::io::sink()).await? != 0 {
        bytes.extend_from_slice(b"\n[output truncated]\n");
    }
    Ok(bytes)
}

pub(crate) async fn output_with_timeout(
    cmd: &mut Command,
    timeout: Duration,
    limit_per_pipe: Option<u64>,
) -> io::Result<Output> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut tree = ProcessTree::spawn(cmd)?;
    let child = tree.child_mut();
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let run = async {
        let (stdout, stderr) = tokio::try_join!(
            collect_pipe(stdout, limit_per_pipe),
            collect_pipe(stderr, limit_per_pipe),
        )?;
        Ok(Output {
            status: child.wait().await?,
            stdout,
            stderr,
        })
    };
    let err = match tokio::time::timeout(timeout, run).await {
        Ok(Ok(output)) => {
            tree.child.take(); // already reaped; preserve normal exit semantics
            return Ok(output);
        }
        Ok(Err(err)) => err,
        Err(_) => io::Error::new(
            io::ErrorKind::TimedOut,
            format!("process timed out after {}ms", timeout.as_millis()),
        ),
    };
    tree.terminate().await?;
    Err(err)
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
    use std::ptr;

    // Handle-based containment, not a PID snapshot or taskkill: a descendant
    // remains in the Job even if the shell that launched it has exited.
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(attributes: *const std::ffi::c_void, name: *const u16) -> RawHandle;
        fn AssignProcessToJobObject(job: RawHandle, process: RawHandle) -> i32;
        fn TerminateJobObject(job: RawHandle, exit_code: u32) -> i32;
    }
    #[link(name = "ntdll")]
    unsafe extern "system" {
        fn NtResumeProcess(process: RawHandle) -> i32;
    }

    pub(super) struct Job(OwnedHandle);

    impl Job {
        pub(super) fn new() -> io::Result<Self> {
            // SAFETY: both optional arguments are null (unnamed, non-inheritable Job).
            let handle = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: CreateJobObjectW gave us sole ownership of this handle.
            Ok(Self(unsafe { OwnedHandle::from_raw_handle(handle) }))
        }

        pub(super) fn attach_and_resume(&self, child: &Child) -> io::Result<()> {
            let handle = child
                .raw_handle()
                .ok_or_else(|| io::Error::other("missing child handle"))?;
            // SAFETY: both owners stay live and the new child was created suspended.
            if unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), handle) } == 0 {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: this is the process handle of that same suspended child.
            let status = unsafe { NtResumeProcess(handle) };
            if status < 0 {
                return Err(io::Error::other(format!("resume failed (NTSTATUS {status:#x})")));
            }
            Ok(())
        }

        pub(super) fn terminate(&self) -> io::Result<()> {
            // SAFETY: self owns the Job handle for this tree only.
            if unsafe { TerminateJobObject(self.0.as_raw_handle(), 1) } == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }
    }
}

#[cfg(test)]
pub(crate) mod fixture {
    use super::*;
    use fs2::FileExt;
    use std::fs::{self, File};
    use std::io::Write;
    use std::path::Path;

    pub(crate) const CASE: &str = "process::fixture::subprocess";
    const MODE: &str = ".spark-runtime-lifecycle-test";

    pub(crate) fn directory(mode: &str) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(MODE), mode).unwrap();
        dir
    }

    pub(crate) fn command(dir: &Path) -> Command {
        let mut cmd = create_tokio_command(std::env::current_exe().unwrap());
        cmd.args(["--exact", CASE]).current_dir(dir);
        cmd
    }

    // Re-exec libtest rather than depending on Node, Bun, PowerShell, a
    // package registry, or global PATH mutations. Do nothing in the suite's
    // own process. All fixtures have a watchdog in case a regression leaks one.
    #[tokio::test]
    async fn subprocess() {
        let Ok(mode) = fs::read_to_string(MODE) else { return };
        if mode == "noisy-install" {
            let chunk = [b'x'; 8192];
            for _ in 0..32 {
                std::io::stdout().write_all(&chunk).unwrap();
                std::io::stderr().write_all(&chunk).unwrap();
            }
            std::process::exit(7);
        }
        if std::env::var_os("FLINT_TEST_TREE_LEAF").is_some() {
            let lock = File::create("leaf.lock").unwrap();
            FileExt::lock_exclusive(&lock).unwrap();
            fs::write("leaf.ready", b"").unwrap();
            std::thread::sleep(Duration::from_secs(30));
            return;
        }
        let lock = File::create("parent.lock").unwrap();
        FileExt::lock_exclusive(&lock).unwrap();
        fs::write("parent.pid", std::process::id().to_string()).unwrap();
        let mut leaf = command(Path::new("."))
            .env("FLINT_TEST_TREE_LEAF", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .kill_on_drop(false) // intentionally leave the leaf in the inherited group/Job
            .spawn()
            .unwrap();
        if mode == "orphan" {
            return; // descendant alone now holds the captured output pipes
        }
        if mode == "rpc" {
            // A real JSON-RPC error must not retire a healthy worker. The next
            // call is acknowledged out-of-band but deliberately never answered.
            let mut line = String::new();
            std::io::stdin().read_line(&mut line).unwrap();
            let request: serde_json::Value = serde_json::from_str(&line).unwrap();
            let reply = serde_json::json!({"id": request["id"], "error": {"message": "fixture error"}});
            writeln!(std::io::stderr(), "{reply}").unwrap();
            line.clear();
            std::io::stdin().read_line(&mut line).unwrap();
            fs::write("rpc.received", b"").unwrap();
        }
        leaf.wait().await.unwrap();
    }

    async fn wait_until(reason: &str, mut condition: impl FnMut() -> bool) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while !condition() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect(reason);
    }

    pub(crate) async fn wait_for_file(dir: &Path, name: &str) {
        wait_until(name, || dir.join(name).exists()).await;
    }

    pub(crate) async fn assert_stopped(dir: &Path) {
        assert!(dir.join("leaf.ready").exists(), "descendant must have run");
        wait_until("parent and descendant should both exit", || {
            ["parent.lock", "leaf.lock"].iter().all(|name| {
                File::options().read(true).write(true).open(dir.join(name))
                    .is_ok_and(|file| FileExt::try_lock_exclusive(&file).is_ok())
            })
        }).await;
        // Locks are released by a zombie too. Linux lets us additionally
        // prove that the host reaped its direct child, including on Drop.
        #[cfg(target_os = "linux")]
        if Path::new("/proc/self/stat").exists() {
            let pid = fs::read_to_string(dir.join("parent.pid")).unwrap();
            wait_until("group leader should be reaped", || !Path::new("/proc").join(&pid).exists()).await;
        }
    }
}

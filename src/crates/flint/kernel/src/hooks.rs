//! Human-side lifecycle hooks (`on_session_start`, `pre_bash`, `post_bash`, `post_turn`).
//!
//! Each hook receives a JSON event object on stdin. A non-zero exit from `pre_bash` blocks the
//! command and returns stderr (or stdout) to the model as the refusal reason; observational hooks
//! never fail a turn.

use std::io;
use std::path::Path;
use std::process::{Output, Stdio};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};

use crate::config::{HookSpec, HooksConfig};
use crate::shell::{detect_shell, ShellFlavor};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HookEvent {
    OnSessionStart,
    PreBash,
    PostBash,
    PostTurn,
}

impl HookEvent {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OnSessionStart => "on_session_start",
            Self::PreBash => "pre_bash",
            Self::PostBash => "post_bash",
            Self::PostTurn => "post_turn",
        }
    }
}

/// The kernel deliberately has no services-core dependency. Hooks, unlike interactive
/// shell commands, own their descendants; a timer around wait_with_output alone cannot
/// stop a grandchild holding a pipe open after its parent has exited.
struct HookTree {
    #[cfg(unix)]
    pgid: Option<libc::pid_t>,
    #[cfg(windows)]
    job: Option<win32job::Job>,
}

impl HookTree {
    async fn spawn(cmd: &mut Command) -> io::Result<(Child, Self)> {
        cmd.kill_on_drop(true);
        #[cfg(unix)]
        {
            cmd.process_group(0);
            let child = cmd.spawn()?;
            let pgid = child.id().expect("just spawned") as libc::pid_t;
            Ok((child, Self { pgid: Some(pgid) }))
        }
        #[cfg(windows)]
        {
            // Never run even the shell's startup scripts outside the Job. Tokio doesn't
            // expose the primary thread handle, so resume via the process handle it owns.
            #[link(name = "ntdll")]
            unsafe extern "system" {
                fn NtResumeProcess(process: std::os::windows::io::RawHandle) -> i32;
            }
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            const CREATE_SUSPENDED: u32 = 0x0000_0004;
            let mut limits = win32job::ExtendedLimitInfo::new();
            limits.limit_kill_on_job_close();
            let job = win32job::Job::create_with_limit_info(&limits).map_err(io::Error::other)?;
            let mut child = cmd
                .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
                .spawn()?;
            let attached = (|| {
                let handle = child
                    .raw_handle()
                    .ok_or_else(|| io::Error::other("missing hook process handle"))?;
                job.assign_process(handle as isize)
                    .map_err(io::Error::other)?;
                // SAFETY: child owns this live handle to the process we just created suspended.
                let status = unsafe { NtResumeProcess(handle) };
                if status < 0 {
                    return Err(io::Error::other(format!(
                        "cannot resume hook (NTSTATUS {status:#x})"
                    )));
                }
                Ok(())
            })();
            if let Err(err) = attached {
                child.kill().await?;
                return Err(err);
            }
            Ok((child, Self { job: Some(job) }))
        }
    }

    fn terminate(&mut self) -> io::Result<()> {
        #[cfg(unix)]
        if let Some(pgid) = self.pgid.take() {
            // SAFETY: the positive pgid identifies the group created by process_group(0).
            if unsafe { libc::killpg(pgid, libc::SIGKILL) } < 0 {
                let err = io::Error::last_os_error();
                if err.raw_os_error() != Some(libc::ESRCH) {
                    return Err(err);
                }
            }
        }
        #[cfg(windows)]
        drop(self.job.take()); // KILL_ON_JOB_CLOSE
        Ok(())
    }
}

impl Drop for HookTree {
    fn drop(&mut self) {
        // Also contain cancelled run_hooks futures.
        let _ = self.terminate();
    }
}

// Keep enough bytes for the 1000-character refusal reason. Continue draining
// after the cap: dropping the pipe would change the hook's exit status.
const DIAGNOSTIC_BYTES: usize = 8192;
async fn drain_hook_pipe(mut pipe: impl AsyncRead + Unpin) -> io::Result<Vec<u8>> {
    let mut prefix = Vec::new();
    let mut chunk = [0; DIAGNOSTIC_BYTES];
    loop {
        let n = pipe.read(&mut chunk).await?;
        if n == 0 {
            return Ok(prefix);
        }
        prefix.extend_from_slice(&chunk[..n.min(DIAGNOSTIC_BYTES - prefix.len())]);
    }
}

async fn run_hook_command(mut cmd: Command, body: &[u8], timeout: Duration) -> io::Result<Output> {
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let deadline = tokio::time::Instant::now() + timeout;
    let (mut child, mut tree) = HookTree::spawn(&mut cmd).await?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let io = async {
        let input = async move {
            let sent = async {
                stdin.write_all(body).await?;
                stdin.shutdown().await
            }
            .await;
            // Hooks are allowed to exit without consuming the entire event.
            sent.or_else(|e| {
                if e.kind() == io::ErrorKind::BrokenPipe {
                    Ok(())
                } else {
                    Err(e)
                }
            })
        };
        // Drain both outputs while supplying input. Don't reap the leader until EOF:
        // on Unix its PID then still anchors the group if descendants hold the pipes.
        let ((), stdout, stderr) =
            tokio::try_join!(input, drain_hook_pipe(stdout), drain_hook_pipe(stderr))?;
        Ok(Output {
            status: child.wait().await?,
            stdout,
            stderr,
        })
    };
    let result = match tokio::time::timeout_at(deadline, io).await {
        Ok(Ok(output)) if tokio::time::Instant::now() < deadline => Ok(output),
        Ok(Err(error)) => Err(error),
        _ => Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "hook deadline exceeded",
        )),
    };
    if result.is_err() {
        let stopped = tree.terminate();
        let _ = child.start_kill();
        child.wait().await?;
        stopped?;
    }
    result
}

/// Run all configured hooks for `event`.
/// When `blocking` is true (`pre_bash`), returns `Some(reason)` on the first non-zero exit/error.
pub async fn run_hooks(
    hooks: &HooksConfig,
    event: HookEvent,
    mut payload: serde_json::Map<String, Value>,
    cwd: Option<&Path>,
    blocking: bool,
) -> Option<String> {
    let specs: &[HookSpec] = match event {
        HookEvent::OnSessionStart => &hooks.on_session_start,
        HookEvent::PreBash => &hooks.pre_bash,
        HookEvent::PostBash => &hooks.post_bash,
        HookEvent::PostTurn => &hooks.post_turn,
    };
    if specs.is_empty() {
        return None;
    }

    payload.insert("event".to_string(), json!(event.as_str()));
    let body = format!(
        "{}\n",
        serde_json::to_string(&Value::Object(payload)).unwrap_or_else(|_| "{}".to_string())
    );
    let shell = detect_shell(None);

    for spec in specs {
        let cmd_str = spec.command();
        if cmd_str.is_empty() {
            continue;
        }
        let mut cmd = Command::new(&shell.program);
        match shell.flavor {
            ShellFlavor::Bash => {
                cmd.arg("-lc").arg(cmd_str);
            }
            ShellFlavor::PowerShell => {
                cmd.args(["-NoProfile", "-NonInteractive", "-Command", cmd_str]);
            }
        }
        if let Some(dir) = cwd.filter(|d| d.is_dir()) {
            cmd.current_dir(dir);
        }
        let timeout = Duration::from_secs_f64(spec.timeout_s());
        match run_hook_command(cmd, body.as_bytes(), timeout).await {
            Ok(output) => {
                if blocking && !output.status.success() {
                    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
                    let msg = if !stderr.is_empty() { stderr } else { stdout };
                    if !msg.is_empty() {
                        let truncated: String = msg.chars().take(1000).collect();
                        return Some(truncated);
                    }
                    return Some(format!(
                        "hook exited with status {}",
                        output.status.code().unwrap_or(-1)
                    ));
                }
            }
            Err(err) if err.kind() == io::ErrorKind::TimedOut => {
                if blocking {
                    return Some(format!("hook timed out after {:.0}s", spec.timeout_s()));
                }
            }
            Err(err) => {
                if blocking {
                    return Some(format!("hook could not run ({err})"));
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    const FIXTURE: &str = "hooks::tests::hook_process_fixture";
    const MODE: &str = "FLINT_KERNEL_TEST_HOOK_MODE";
    const PIPE_BYTES: usize = 512 * 1024;

    // Re-execute this test binary instead of relying on sh, PowerShell, network,
    // OS-specific PID tools, or timing a delayed side effect from an orphan.
    #[test]
    fn hook_process_fixture() {
        let Ok(mode) = std::env::var(MODE) else {
            return;
        };
        match mode.as_str() {
            "duplex" => {
                let chunk = vec![b'x'; PIPE_BYTES];
                std::io::stdout().write_all(&chunk).unwrap();
                std::io::stderr().write_all(&chunk).unwrap();
                let mut body = Vec::new();
                std::io::stdin().read_to_end(&mut body).unwrap();
                assert_eq!(body, chunk);
            }
            "parent" => {
                let mut descendant = std::process::Command::new(std::env::current_exe().unwrap());
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    descendant.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
                }
                // The parent exits, but the descendant keeps both output pipes open
                // and never reads stdin. Killing only the immediate child cannot pass.
                let _child = descendant
                    .args(["--exact", FIXTURE, "--nocapture"])
                    .env(MODE, "descendant")
                    .spawn()
                    .unwrap();
            }
            "descendant" => {
                let lock = std::fs::File::create("descendant.lock").unwrap();
                fs2::FileExt::lock_exclusive(&lock).unwrap();
                std::fs::write("ready", b"1").unwrap();
                for _ in 0..64 {
                    std::io::stdout().write_all(&[1; 8192]).unwrap();
                    std::io::stderr().write_all(&[2; 8192]).unwrap();
                }
                std::thread::sleep(Duration::from_secs(20));
                drop(lock);
            }
            _ => panic!("unknown fixture mode"),
        }
    }

    fn fixture(mode: &str) -> Command {
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args(["--exact", FIXTURE, "--nocapture"])
            .env(MODE, mode);
        cmd
    }

    #[tokio::test]
    async fn hook_drains_outputs_while_writing_large_input() {
        let result = run_hook_command(
            fixture("duplex"),
            &vec![b'x'; PIPE_BYTES],
            Duration::from_secs(8),
        )
        .await
        .unwrap();
        assert!(result.status.success());
        assert_eq!(result.stdout.len(), DIAGNOSTIC_BYTES);
        assert_eq!(result.stderr.len(), DIAGNOSTIC_BYTES);
    }

    #[tokio::test]
    async fn hook_deadline_terminates_descendant_after_leader_exit() {
        let dir = tempfile::tempdir().unwrap();
        let mut cmd = fixture("parent");
        cmd.current_dir(dir.path());
        let error = tokio::time::timeout(
            Duration::from_secs(10),
            run_hook_command(cmd, &vec![b'x'; PIPE_BYTES], Duration::from_secs(3)),
        )
        .await
        .expect("blocked pipes must not stall the deadline")
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert!(
            dir.path().join("ready").exists(),
            "descendant did not start"
        );
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(dir.path().join("descendant.lock"))
            .unwrap();
        // The OS releases this lock only when the descendant exits. On Windows
        // closing a Job can complete asynchronously with respect to its descendants.
        tokio::time::timeout(Duration::from_secs(2), async {
            while fs2::FileExt::try_lock_exclusive(&file).is_err() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("descendant survived termination of the hook");
    }
}

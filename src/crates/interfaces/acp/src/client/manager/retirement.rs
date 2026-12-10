//! Only host-generated identifiers and numeric/process status facts belong here.
use std::collections::hash_map::RandomState;
use std::fmt;
use std::hash::BuildHasher;
use std::process::ExitStatus;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, LazyLock, Mutex, OnceLock,
};
use std::time::Duration;

use openbitfun_services_core::process_manager::create_tokio_command;
use openbitfun_services_core::process_tree::{CleanupOutcome, ProcessTreeChild};

#[derive(Clone, Copy)]
pub(super) enum StopReason {
    IdleTtl(u64),
    LruCap(u64),
    PromptCancelled,
    SetupCancelled,
    Shutdown,
    SessionReleased,
    AccountSwitch,
    ConfigDisabled,
    StartupCancelled,
    StartupFailed,
    StartupTimeout,
    SessionInitFailed,
    UnconfirmedPrompt,
    TransportClosed,
    TransportError,
}

impl StopReason {
    pub(super) fn idle_snapshot(self) -> Option<u64> {
        match self {
            Self::IdleTtl(last) | Self::LruCap(last) => Some(last),
            _ => None,
        }
    }
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::IdleTtl(_) => "idle_ttl",
            Self::LruCap(_) => "lru_cap",
            Self::PromptCancelled => "prompt_cancelled",
            Self::SetupCancelled => "setup_cancelled",
            Self::Shutdown => "shutdown",
            Self::SessionReleased => "session_released",
            Self::AccountSwitch => "account_switch",
            Self::ConfigDisabled => "config_disabled",
            Self::StartupCancelled => "startup_cancelled",
            Self::StartupFailed => "startup_failed",
            Self::StartupTimeout => "startup_timeout",
            Self::SessionInitFailed => "session_init_failed",
            Self::UnconfirmedPrompt => "unconfirmed_prompt",
            Self::TransportClosed => "transport_closed",
            Self::TransportError => "transport_error",
        }
    }
    pub(super) fn transport_ended(self) -> bool {
        matches!(self, Self::TransportError | Self::TransportClosed)
    }
}

static NEXT_INSTANCE: AtomicU64 = AtomicU64::new(1);
static SESSION_TAGS: LazyLock<RandomState> = LazyLock::new(RandomState::new);

pub(super) struct Instance {
    id: u64,
    session_tag: Option<u64>,
    front_pid: OnceLock<u32>,
    workers: Mutex<WorkerSnapshot>,
}
#[derive(Default)]
struct WorkerSnapshot {
    generation: u64,
    sampled_at: Option<u64>,
    pids: Option<Vec<u32>>,
}

impl Instance {
    pub(super) fn new(session: Option<&str>) -> Self {
        Self {
            id: NEXT_INSTANCE.fetch_add(1, Ordering::Relaxed),
            session_tag: session.map(|s| SESSION_TAGS.hash_one(s)),
            front_pid: OnceLock::new(),
            workers: Mutex::default(),
        }
    }
    pub(super) fn capture_front_pid(&self, child: &ProcessTreeChild) {
        // The process-tree owner exposes its PID only in its diagnostic view.
        // Fail to "unknown" if that changes; never address/signal a process by
        // this value. Termination always uses the original ProcessTreeChild.
        let debug = format!("{child:?}");
        if let Some(pid) = debug
            .strip_prefix("ProcessTreeChild { process_id: Some(")
            .and_then(|s| s.split_once(')'))
            .and_then(|(pid, _)| pid.parse().ok())
        {
            let _ = self.front_pid.set(pid);
        }
    }

    pub(super) fn observe_worker(self: &Arc<Self>) {
        let Some(&front) = self.front_pid.get() else {
            return;
        };
        // A front may rebind to a different worker on the next attach. Never
        // attribute a late OS sample from the previous attach to the new one.
        let generation = {
            let mut sample = self.workers.lock().unwrap();
            sample.generation += 1;
            sample.pids = None;
            sample.sampled_at = None;
            sample.generation
        };
        let instance = self.clone();
        tokio::spawn(async move {
            let pids = workers_of(front).await;
            let mut sample = instance.workers.lock().unwrap();
            if sample.generation == generation {
                sample.pids = pids;
                sample.sampled_at = Some(super::now_epoch_ms());
            }
        });
    }
}

impl fmt::Display for Instance {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "session_tag=")?;
        if let Some(tag) = self.session_tag {
            write!(f, "{tag:016x}")?;
        } else {
            f.write_str("none")?;
        }
        write!(f, " connection_instance={} front_pid=", self.id)?;
        match self.front_pid.get() {
            Some(pid) => write!(f, "{pid}")?,
            None => f.write_str("unknown")?,
        }
        let workers = self.workers.lock().unwrap();
        f.write_str(" worker_pid=")?;
        match workers.pids.as_deref() {
            Some([pid]) => write!(f, "{pid}")?,
            Some(pids) => write!(f, "{pids:?}")?,
            None => f.write_str("unknown")?,
        }
        if let Some(at) = workers.sampled_at {
            write!(f, " worker_sample_epoch_ms={at}")?;
        }
        Ok(())
    }
}

// Sample only direct agy --worker children of the captured local front;
// an SSH/in-process transport or unavailable platform probe has no local PID.
async fn workers_of(front: u32) -> Option<Vec<u32>> {
    #[cfg(windows)]
    let mut cmd = {
        let path = std::path::PathBuf::from(std::env::var_os("SystemRoot")?)
            .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
        let mut cmd = create_tokio_command(path);
        cmd.args(["-NoProfile", "-NonInteractive", "-Command"]).arg(format!(
            r#"Get-CimInstance Win32_Process -Property ProcessId,CommandLine -Filter "ParentProcessId={front} AND Name='agy.exe'" | Where-Object {{ $_.CommandLine -match '(?:^|\s)--worker(?:\s|$|=)' }} | ForEach-Object {{ $_.ProcessId }}"#
        ));
        cmd
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut cmd = create_tokio_command("/usr/bin/pgrep");
        cmd.args([
            "-P",
            &front.to_string(),
            "-f",
            r"(^|/)agy .*--worker( |$|=)",
        ]);
        cmd
    };
    let output = tokio::time::timeout(Duration::from_secs(3), cmd.kill_on_drop(true).output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    std::str::from_utf8(&output.stdout)
        .ok()?
        .split_whitespace()
        .map(|value| value.parse::<u32>().ok().filter(|&pid| pid != 0))
        .collect()
}

pub(super) struct Exit {
    pub outcome: &'static str,
    pub status: Option<ExitStatus>,
    pub tree_cleanup: Option<CleanupOutcome>,
    pub error: Option<std::io::ErrorKind>,
}

pub(super) async fn terminate(mut child: ProcessTreeChild) -> Exit {
    let before = child.try_wait().ok().flatten();
    // Even a previously exited front may still have descendants in the job.
    let cleanup = child.terminate(Duration::from_millis(750)).await;
    let status = before.or_else(|| child.try_wait().ok().flatten());
    let outcome = match cleanup {
        Err(_) => "cleanup_failed",
        Ok(_) if before.is_some() => "already_exited",
        Ok(CleanupOutcome::AlreadyExited) => "already_exited",
        #[cfg(unix)]
        Ok(CleanupOutcome::Graceful) => "graceful",
        Ok(CleanupOutcome::Forced) => "forced",
    };
    Exit {
        outcome,
        status,
        tree_cleanup: cleanup.as_ref().ok().copied(),
        error: cleanup.err().map(|e| e.kind()),
    }
}

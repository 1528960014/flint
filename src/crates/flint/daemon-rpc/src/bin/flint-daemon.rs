//! Standalone Flint Rust Daemon (`flint-daemon --stdio`) for the Electron
//! desktop shell.

use flint_daemon_rpc::{
    register_default_commands, run_stdio_server, DaemonEventBus, DaemonRouter,
};
use std::sync::Arc;
use std::time::Duration;

const PARENT_PID_ENV: &str = "FLINT_PARENT_PID";
const PARENT_PID_POLL_INTERVAL: Duration = Duration::from_secs(2);

fn parse_parent_pid(raw: Option<&str>, self_pid: u32) -> Option<u32> {
    let pid = raw?.trim().parse::<u32>().ok()?;
    if pid == 0 || pid == self_pid {
        return None;
    }
    Some(pid)
}

#[cfg(windows)]
fn is_process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;
    const ERROR_ACCESS_DENIED: u32 = 5;

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(
            desired_access: u32,
            inherit_handle: i32,
            process_id: u32,
        ) -> *mut std::ffi::c_void;
        fn GetExitCodeProcess(handle: *mut std::ffi::c_void, exit_code: *mut u32) -> i32;
        fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
        fn GetLastError() -> u32;
    }

    // SAFETY: Standard kernel32 Win32 process query APIs; handle is checked for null
    // and closed before returning.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return GetLastError() == ERROR_ACCESS_DENIED;
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code);
        CloseHandle(handle);
        ok != 0 && exit_code == STILL_ACTIVE
    }
}

#[cfg(unix)]
fn is_process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let Ok(pid_i32) = i32::try_from(pid) else {
        return false;
    };
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    // SAFETY: POSIX `kill(pid, 0)` checks process existence without delivering a signal.
    let rc = unsafe { kill(pid_i32, 0) };
    if rc == 0 {
        true
    } else {
        std::io::Error::last_os_error().kind() == std::io::ErrorKind::PermissionDenied
    }
}

#[cfg(not(any(windows, unix)))]
fn is_process_alive(_pid: u32) -> bool {
    true
}

fn spawn_parent_pid_watchdog_with<F>(
    parent_pid: u32,
    router: Arc<DaemonRouter>,
    events: DaemonEventBus,
    poll_interval: Duration,
    mut is_alive: F,
) -> tokio::task::JoinHandle<()>
where
    F: FnMut(u32) -> bool + Send + 'static,
{
    tokio::spawn(async move {
        let mut shutdown_rx = router.subscribe_shutdown();
        let mut ticker = tokio::time::interval(poll_interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        // Consume the immediate first tick so we start polling after one interval.
        ticker.tick().await;

        loop {
            tokio::select! {
                biased;
                res = shutdown_rx.wait_for(|&v| v) => {
                    if res.is_ok() || router.is_shutdown_requested() {
                        break;
                    }
                }
                _ = ticker.tick() => {
                    if !is_alive(parent_pid) {
                        eprintln!(
                            "[flint-daemon] parent process {parent_pid} is no longer running; shutting down"
                        );
                        events.emit(
                            "flint://daemon-shutdown",
                            serde_json::json!({
                                "reason": "parent_exited",
                                "parentPid": parent_pid,
                            }),
                        );
                        router.request_shutdown();
                        break;
                    }
                }
            }
        }
    })
}

fn maybe_spawn_parent_pid_watchdog(
    router: Arc<DaemonRouter>,
    events: DaemonEventBus,
) -> Option<tokio::task::JoinHandle<()>> {
    let raw = std::env::var(PARENT_PID_ENV).ok();
    let parent_pid = parse_parent_pid(raw.as_deref(), std::process::id())?;
    Some(spawn_parent_pid_watchdog_with(
        parent_pid,
        router,
        events,
        PARENT_PID_POLL_INTERVAL,
        is_process_alive,
    ))
}

/// Aligns `openbitfun-core::PathManager` environment overrides with Flint's
/// authoritative storage roots (`%APPDATA%\flint` and `%USERPROFILE%\.flint`,
/// or explicit `FLINT_DATA_DIR` / `FLINT_HOME_DIR` sandbox overrides) BEFORE
/// spawning the Tokio multi-thread runtime.
///
/// Without this, any `flint-daemon` binary compiled without compile-time
/// `OPENBITFUN_DATA_NAMESPACE=flint` falls back to `openbitfun` inside
/// `openbitfun-core::PathManager` / `openbitfun-acp::AcpClientService`, causing
/// Antigravity accounts and ACP configs to miss `%APPDATA%\flint`.
fn align_openbitfun_storage_env() {
    let roots = flint_daemon_rpc::config::FlintStorageRoots::from_env();
    if std::env::var_os("OPENBITFUN_USER_ROOT")
        .map(|v| v.is_empty())
        .unwrap_or(true)
    {
        std::env::set_var("OPENBITFUN_USER_ROOT", &roots.user_root);
    }
    if std::env::var_os("OPENBITFUN_HOME")
        .map(|v| v.is_empty())
        .unwrap_or(true)
    {
        std::env::set_var("OPENBITFUN_HOME", &roots.product_home_dir);
    }
}

fn main() {
    #[cfg(windows)]
    flint_kernel::browser_guard::dispatch();
    // Must execute single-threaded before Tokio worker threads spawn.
    align_openbitfun_storage_env();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to build Tokio runtime for flint-daemon");
    #[cfg(windows)]
    flint_kernel::browser_guard::startup_sweep();
    runtime.block_on(async_main());
}

async fn async_main() {
    let mut router = DaemonRouter::new();
    register_default_commands(&mut router, env!("CARGO_PKG_VERSION"));
    let router = Arc::new(router);

    // 幂等播种/热升级内置 Spark（与旧 Tauri 入口 app_state.rs 对齐；后台执行不阻塞冷启动）。
    if let Some(spark_manager) = flint_spark_runtime::try_get_global_spark_manager() {
        tokio::spawn(async move {
            if let Err(error) = flint_spark_runtime::seed_builtin_sparks(&spark_manager).await {
                eprintln!("[flint-daemon] builtin spark seed failed: {error}");
            }
        });
    }

    // 幂等释放内置技能到 `<user_skills_dir>/.system`（后台预热，并与 scan_skills_async 共享文件锁防竞态）。
    tokio::spawn(async {
        if let Err(error) =
            openbitfun_core::service::skills::builtin::ensure_builtin_skills_installed().await
        {
            eprintln!("[flint-daemon] builtin skills install failed: {error}");
        }
    });

    let events = DaemonEventBus::new(4096);
    let watchdog = maybe_spawn_parent_pid_watchdog(Arc::clone(&router), events.clone());
    let server_res = run_stdio_server(Arc::clone(&router), events).await;
    #[cfg(windows)]
    flint_kernel::browser_guard::retire_runtime();
    router.request_shutdown();
    if let Some(handle) = watchdog {
        handle.abort();
    }

    if let Err(error) = server_res {
        eprintln!("[flint-daemon] fatal stdio server error: {error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn parse_parent_pid_rejects_empty_zero_invalid_and_self() {
        assert_eq!(parse_parent_pid(None, 42), None);
        assert_eq!(parse_parent_pid(Some(""), 42), None);
        assert_eq!(parse_parent_pid(Some("   "), 42), None);
        assert_eq!(parse_parent_pid(Some("0"), 42), None);
        assert_eq!(parse_parent_pid(Some("42"), 42), None);
        assert_eq!(parse_parent_pid(Some("not-a-pid"), 42), None);
        assert_eq!(parse_parent_pid(Some(" 12345 "), 42), Some(12345));
    }

    #[test]
    fn is_process_alive_detects_current_process_and_rejects_zero() {
        assert!(is_process_alive(std::process::id()));
        assert!(!is_process_alive(0));
    }

    #[tokio::test]
    async fn parent_pid_watchdog_requests_shutdown_when_parent_exits() {
        let router = Arc::new(DaemonRouter::new());
        let events = DaemonEventBus::new(16);
        let mut rx = events.subscribe();
        let probes = Arc::new(AtomicUsize::new(0));
        let probes_bg = Arc::clone(&probes);

        let handle = spawn_parent_pid_watchdog_with(
            999_999,
            Arc::clone(&router),
            events,
            Duration::from_millis(15),
            move |_| probes_bg.fetch_add(1, Ordering::SeqCst) == 0,
        );

        let mut shutdown_rx = router.subscribe_shutdown();
        tokio::time::timeout(Duration::from_secs(2), shutdown_rx.wait_for(|&v| v))
            .await
            .expect("watchdog should trigger shutdown")
            .expect("shutdown channel should stay open");
        handle.await.expect("watchdog task should exit cleanly");

        assert!(router.is_shutdown_requested());
        assert!(probes.load(Ordering::SeqCst) >= 2);
        let evt = rx.try_recv().expect("expected shutdown event");
        assert_eq!(evt.event, "flint://daemon-shutdown");
        assert_eq!(evt.payload["reason"], "parent_exited");
        assert_eq!(evt.payload["parentPid"], 999_999);
    }
}

//! JS worker pool: LRU pool, get_or_spawn, call, stop_all, install_deps.

use crate::worker::{JsWorker, SharedSparkWorkerEventSink, WorkerProcess};
use crate::ports::{
    SparkInstallDepsRequest, SparkPortError, SparkPortErrorKind, SparkPortFuture,
    SparkRuntimePort,
};
use crate::runtime::{detect_runtime, DetectedRuntime};
use crate::model::{NodePermissions, NpmDep};
pub use crate::worker_spec::InstallResult;
use crate::worker_spec::{
    plan_install_deps, select_lru_worker, worker_is_idle, worker_pool_at_capacity, InstallDepsPlan,
};
use serde_json::Value;
use std::collections::HashMap;
use std::fmt;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SparkWorkerPoolErrorKind {
    NotFound,
    Validation,
    Io,
    RuntimeUnavailable,
    Backend,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SparkWorkerPoolError {
    kind: SparkWorkerPoolErrorKind,
    message: String,
}

impl SparkWorkerPoolError {
    pub fn new(kind: SparkWorkerPoolErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    pub fn validation(message: impl Into<String>) -> Self {
        Self::new(SparkWorkerPoolErrorKind::Validation, message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(SparkWorkerPoolErrorKind::NotFound, message)
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self::new(SparkWorkerPoolErrorKind::Io, message)
    }

    pub fn kind(&self) -> SparkWorkerPoolErrorKind {
        self.kind
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for SparkWorkerPoolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for SparkWorkerPoolError {}

pub type SparkWorkerPoolResult<T> = Result<T, SparkWorkerPoolError>;

struct WorkerEntry {
    revision: String,
    worker: Arc<Mutex<JsWorker>>,
    process: WorkerProcess,
}

impl WorkerEntry {
    fn needs_replacement(&self, now: i64) -> bool {
        !self.process.is_running() || self.worker.try_lock()
            .is_ok_and(|worker| worker_is_idle(now, worker.last_activity_ms()))
    }
}

impl Drop for WorkerEntry {
    fn drop(&mut self) {
        // Removing an entry revokes even outstanding Arc<Mutex<JsWorker>>
        // handles, including if stop/eviction itself is cancelled.
        self.process.stop_now();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExistingWorkerAdmission {
    DrainIdle,
    Reuse,
    ReplaceStaleRevision,
}

fn plan_existing_worker_admission(
    existing_revision: &str,
    requested_revision: &str,
    is_idle: bool,
) -> ExistingWorkerAdmission {
    if is_idle {
        ExistingWorkerAdmission::DrainIdle
    } else if existing_revision == requested_revision {
        ExistingWorkerAdmission::Reuse
    } else {
        ExistingWorkerAdmission::ReplaceStaleRevision
    }
}

fn spawn_worker_reaper() -> Arc<Mutex<HashMap<String, WorkerEntry>>> {
    let workers = Arc::new(Mutex::new(HashMap::<String, WorkerEntry>::new()));

    // Background task: evict idle workers every 60s without waiting for a new spawn.
    let workers_bg = Arc::downgrade(&workers);
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
        interval.tick().await; // skip first immediate tick
        loop {
            interval.tick().await;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as i64;
            let idle_workers = {
                let Some(workers) = workers_bg.upgrade() else { break };
                let mut guard = workers.lock().await;
                drain_idle_workers(&mut guard, now)
            };
            kill_worker_entries(idle_workers).await;
        }
    });

    workers
}

fn drain_idle_workers(guard: &mut HashMap<String, WorkerEntry>, now: i64) -> Vec<WorkerEntry> {
    let to_remove = guard
        .iter()
        .filter(|(_, entry)| entry.needs_replacement(now))
        .map(|(key, _)| key.clone())
        .collect::<Vec<_>>();

    to_remove
        .into_iter()
        .filter_map(|key| guard.remove(&key))
        .collect()
}

fn drain_lru_worker(guard: &mut HashMap<String, WorkerEntry>) -> Option<WorkerEntry> {
    let oldest_id = select_lru_worker(guard.iter().filter_map(|(id, entry)| {
        entry
            .worker
            .try_lock()
            .map(|worker| (id.as_str(), worker.last_activity_ms()))
            .ok()
    }))
    .unwrap_or_default();

    if oldest_id.is_empty() {
        return None;
    }

    guard.remove(&oldest_id)
}

async fn kill_worker_entries(entries: Vec<WorkerEntry>) {
    for entry in entries {
        entry.process.stop().await;
    }
}

pub struct JsWorkerPool {
    workers: Arc<Mutex<HashMap<String, WorkerEntry>>>,
    spawn_lock: Arc<Mutex<()>>,
    runtime: DetectedRuntime,
    worker_host_path: PathBuf,
    miniapps_dir: PathBuf,
    event_sink: Option<SharedSparkWorkerEventSink>,
}

impl JsWorkerPool {
    pub fn new(
        miniapps_dir: PathBuf,
        worker_host_path: PathBuf,
        event_sink: Option<SharedSparkWorkerEventSink>,
    ) -> SparkWorkerPoolResult<Self> {
        let runtime = detect_runtime().ok_or_else(|| {
            SparkWorkerPoolError::validation(
                "No JS runtime found (install Bun or Node.js)".to_string(),
            )
        })?;
        Ok(Self::from_runtime(
            miniapps_dir,
            worker_host_path,
            runtime,
            event_sink,
        ))
    }

    pub fn from_runtime(
        miniapps_dir: PathBuf,
        worker_host_path: PathBuf,
        runtime: DetectedRuntime,
        event_sink: Option<SharedSparkWorkerEventSink>,
    ) -> Self {
        let workers = spawn_worker_reaper();

        Self {
            workers,
            spawn_lock: Arc::new(Mutex::new(())),
            runtime,
            worker_host_path,
            miniapps_dir,
            event_sink,
        }
    }

    fn miniapp_dir(&self, app_id: &str) -> SparkWorkerPoolResult<PathBuf> {
        if !crate::storage::is_safe_storage_segment(app_id) {
            return Err(SparkWorkerPoolError::validation(format!(
                "Invalid Spark app_id: '{app_id}'"
            )));
        }
        Ok(self.miniapps_dir.join(app_id))
    }

    pub fn runtime_info(&self) -> &DetectedRuntime {
        &self.runtime
    }

    /// Get or spawn a Worker for the app. policy_json is the resolved permission policy JSON string.
    pub async fn get_or_spawn(
        &self,
        app_id: &str,
        worker_revision: &str,
        policy_json: &str,
        node_perms: Option<&NodePermissions>,
    ) -> SparkWorkerPoolResult<Arc<Mutex<JsWorker>>> {
        let app_dir = self.miniapp_dir(app_id)?;
        self.get_or_spawn_with_app_dir(
            app_id,
            app_id,
            &app_dir,
            worker_revision,
            policy_json,
            node_perms,
        )
        .await
    }

    pub async fn get_or_spawn_with_app_dir(
        &self,
        worker_key: &str,
        app_id: &str,
        app_dir: &Path,
        worker_revision: &str,
        policy_json: &str,
        node_perms: Option<&NodePermissions>,
    ) -> SparkWorkerPoolResult<Arc<Mutex<JsWorker>>> {
        let _spawn_guard = self.spawn_lock.lock().await;
        let mut workers_to_kill = Vec::new();

        {
            let mut guard = self.workers.lock().await;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as i64;
            if let Some(entry) = guard.remove(worker_key) {
                let needs_replacement = entry.needs_replacement(now);
                match plan_existing_worker_admission(&entry.revision, worker_revision, needs_replacement) {
                    ExistingWorkerAdmission::Reuse => {
                        let worker = Arc::clone(&entry.worker);
                        guard.insert(worker_key.to_string(), entry);
                        return Ok(worker);
                    }
                    ExistingWorkerAdmission::DrainIdle
                    | ExistingWorkerAdmission::ReplaceStaleRevision => {
                        workers_to_kill.push(entry);
                    }
                }
            }

            workers_to_kill.extend(drain_idle_workers(&mut guard, now));
        }

        kill_worker_entries(workers_to_kill).await;

        {
            let mut guard = self.workers.lock().await;
            while worker_pool_at_capacity(guard.len()) {
                let Some(entry) = drain_lru_worker(&mut guard) else {
                    return Err(SparkWorkerPoolError::new(
                        SparkWorkerPoolErrorKind::Backend,
                        "Spark worker pool is at capacity and all workers are busy",
                    ));
                };
                drop(guard);
                kill_worker_entries(vec![entry]).await;
                guard = self.workers.lock().await;
            }
        }

        if !app_dir.exists() {
            return Err(SparkWorkerPoolError::not_found(format!(
                "Spark worker dir not found: {}",
                app_dir.display()
            )));
        }

        let worker = JsWorker::spawn(
            &self.runtime,
            &self.worker_host_path,
            app_dir,
            policy_json,
            app_id.to_string(),
            self.event_sink.clone(),
        )
        .await
        .map_err(SparkWorkerPoolError::validation)?;

        let _timeout_ms = node_perms.and_then(|n| n.timeout_ms).unwrap_or(30_000);
        let process = worker.process.clone();
        let worker = Arc::new(Mutex::new(worker));
        {
            let mut guard = self.workers.lock().await;
            guard.insert(
                worker_key.to_string(),
                WorkerEntry {
                    revision: worker_revision.to_string(),
                    worker: Arc::clone(&worker),
                    process,
                },
            );
        }
        Ok(worker)
    }

    /// Call a method on the app's Worker. Spawns the worker if needed; caller must provide policy_json.
    pub async fn call(
        &self,
        app_id: &str,
        worker_revision: &str,
        policy_json: &str,
        permissions: Option<&NodePermissions>,
        method: &str,
        params: Value,
    ) -> SparkWorkerPoolResult<Value> {
        let worker = self
            .get_or_spawn(app_id, worker_revision, policy_json, permissions)
            .await?;
        let timeout_ms = permissions.and_then(|n| n.timeout_ms).unwrap_or(30_000);
        let guard = worker.lock().await;
        guard
            .call(method, params, timeout_ms)
            .await
            .map_err(SparkWorkerPoolError::validation)
    }

    pub async fn call_with_app_dir(
        &self,
        worker_key: &str,
        app_id: &str,
        app_dir: &Path,
        worker_revision: &str,
        policy_json: &str,
        permissions: Option<&NodePermissions>,
        method: &str,
        params: Value,
    ) -> SparkWorkerPoolResult<Value> {
        let worker = self
            .get_or_spawn_with_app_dir(
                worker_key,
                app_id,
                app_dir,
                worker_revision,
                policy_json,
                permissions,
            )
            .await?;
        let timeout_ms = permissions.and_then(|n| n.timeout_ms).unwrap_or(30_000);
        let guard = worker.lock().await;
        guard
            .call(method, params, timeout_ms)
            .await
            .map_err(SparkWorkerPoolError::validation)
    }

    /// Stop and remove the Worker for the app.
    pub async fn stop(&self, app_id: &str) {
        let _spawn_guard = self.spawn_lock.lock().await;
        let entry = {
            let mut guard = self.workers.lock().await;
            guard.remove(app_id)
        };

        if let Some(entry) = entry {
            kill_worker_entries(vec![entry]).await;
        }
    }

    /// Return app IDs of currently running Workers.
    pub async fn list_running(&self) -> Vec<String> {
        let guard = self.workers.lock().await;
        guard.iter()
            .filter(|(_, entry)| entry.process.is_running())
            .map(|(id, _)| id.clone())
            .collect()
    }

    pub async fn is_running(&self, app_id: &str) -> bool {
        let guard = self.workers.lock().await;
        guard.get(app_id).is_some_and(|entry| entry.process.is_running())
    }

    /// Stop all Workers.
    pub async fn stop_all(&self) {
        let _spawn_guard = self.spawn_lock.lock().await;
        let entries = {
            let mut guard = self.workers.lock().await;
            guard.drain().map(|(_, entry)| entry).collect()
        };
        kill_worker_entries(entries).await;
    }

    pub fn has_installed_deps(&self, app_id: &str) -> bool {
        self.miniapp_dir(app_id)
            .map(|dir| dir.join("node_modules").exists())
            .unwrap_or(false)
    }

    pub fn has_installed_deps_in_dir(&self, app_dir: &Path) -> bool {
        app_dir.join("node_modules").exists()
    }

    /// Install npm dependencies for the app (bun install or npm/pnpm install).
    pub async fn install_deps(
        &self,
        app_id: &str,
        _deps: &[NpmDep],
    ) -> SparkWorkerPoolResult<InstallResult> {
        let app_dir = self.miniapp_dir(app_id)?;
        self.install_deps_in_dir(&app_dir, _deps).await
    }

    pub async fn install_deps_in_dir(
        &self,
        app_dir: &Path,
        _deps: &[NpmDep],
    ) -> SparkWorkerPoolResult<InstallResult> {
        let package_json = app_dir.join("package.json");
        let runtime_kind = self.runtime.kind.clone();
        let (has_package_json, has_pnpm) = tokio::task::spawn_blocking(move || {
            (package_json.exists(), which::which("pnpm").is_ok())
        })
        .await
        .map_err(|e| SparkWorkerPoolError::io(format!("install_deps probe failed: {e}")))?;
        let command = match plan_install_deps(has_package_json, &runtime_kind, has_pnpm) {
            InstallDepsPlan::SkipMissingPackageJson => {
                return Ok(InstallResult {
                    success: true,
                    stdout: String::new(),
                    stderr: String::new(),
                });
            }
            InstallDepsPlan::Run(command) => command,
        };

        let mut cmd = crate::process::create_tokio_command(command.program);
        cmd.args(command.args).current_dir(app_dir);
        run_install(&mut cmd, INSTALL_TIMEOUT).await
    }
}

const INSTALL_TIMEOUT: Duration = Duration::from_secs(120);
const INSTALL_OUTPUT_BYTES: u64 = 64 * 1024; // per diagnostic stream, plus truncation marker

async fn run_install(
    cmd: &mut tokio::process::Command,
    timeout: Duration,
) -> SparkWorkerPoolResult<InstallResult> {
    let output = crate::process::output_with_timeout(cmd, timeout, Some(INSTALL_OUTPUT_BYTES))
        .await
        .map_err(|e| SparkWorkerPoolError::io(format!("install_deps failed: {}", e)))?;
    Ok(InstallResult {
        success: output.status.success(),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}

impl SparkRuntimePort for JsWorkerPool {
    fn detect_runtime(&self) -> SparkPortFuture<'_, Option<DetectedRuntime>> {
        Box::pin(async move { Ok(Some(self.runtime.clone())) })
    }

    fn install_deps(
        &self,
        request: SparkInstallDepsRequest,
    ) -> SparkPortFuture<'_, InstallResult> {
        Box::pin(async move {
            self.install_deps(&request.app_id, &request.dependencies)
                .await
                .map_err(map_miniapp_runtime_port_error)
        })
    }
}

fn map_miniapp_runtime_port_error(error: SparkWorkerPoolError) -> SparkPortError {
    let kind = match error.kind() {
        SparkWorkerPoolErrorKind::NotFound => SparkPortErrorKind::NotFound,
        SparkWorkerPoolErrorKind::Validation => SparkPortErrorKind::InvalidInput,
        SparkWorkerPoolErrorKind::Io => SparkPortErrorKind::Io,
        SparkWorkerPoolErrorKind::RuntimeUnavailable => SparkPortErrorKind::RuntimeUnavailable,
        SparkWorkerPoolErrorKind::Backend => SparkPortErrorKind::Backend,
    };
    SparkPortError::new(kind, error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn install_cancellation_and_timeout_reap_the_entire_process_tree() {
        use crate::process::fixture;
        let dir = fixture::directory("install");
        let mut cmd = fixture::command(dir.path());
        let install = tokio::spawn(async move { run_install(&mut cmd, INSTALL_TIMEOUT).await });
        fixture::wait_for_file(dir.path(), "leaf.ready").await;
        install.abort();
        assert!(install.await.unwrap_err().is_cancelled());
        fixture::assert_stopped(dir.path()).await;

        let dir = fixture::directory("orphan");
        let err = run_install(&mut fixture::command(dir.path()), Duration::from_secs(2))
            .await.unwrap_err();
        assert!(err.to_string().contains("timed out"), "{err}");
        fixture::assert_stopped(dir.path()).await;
    }

    #[tokio::test]
    async fn worker_rpc_error_keeps_worker_but_timeout_reaps_it_and_its_children() {
        use crate::process::fixture;
        use crate::runtime::RuntimeKind;
        let dir = fixture::directory("rpc");
        let runtime = DetectedRuntime {
            kind: RuntimeKind::Node, path: std::env::current_exe().unwrap(), version: "test".into(),
        };
        let worker = JsWorker::spawn(&runtime, Path::new("--exact"), dir.path(), fixture::CASE, "demo".into(), None)
            .await.unwrap();
        fixture::wait_for_file(dir.path(), "leaf.ready").await;
        assert_eq!(worker.call("first", serde_json::Value::Null, 3000).await.unwrap_err(), "fixture error");
        assert!(worker.process.is_running());
        let err = worker.call("second", serde_json::Value::Null, 1000).await.unwrap_err();
        assert!(err.contains("timeout"), "{err}");
        assert!(dir.path().join("rpc.received").is_file());
        assert!(!worker.process.is_running());
        fixture::assert_stopped(dir.path()).await;
    }
    use crate::runtime::RuntimeKind;
    use std::fs;
    use std::path::{Path, PathBuf};

    struct TestTempDir {
        path: PathBuf,
    }

    impl TestTempDir {
        fn new(prefix: &str) -> Self {
            let path = std::env::temp_dir().join(format!("{}-{}", prefix, uuid::Uuid::new_v4()));
            fs::create_dir_all(&path).expect("test root should be created");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TestTempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[tokio::test]
    async fn runtime_port_adapter_preserves_existing_runtime_and_noop_install() {
        let root = TestTempDir::new("openbitfun-Spark-runtime-port");
        let miniapps_dir = root.path().join("miniapps");
        let app_id = "demo_app";
        tokio::fs::create_dir_all(miniapps_dir.join(app_id))
            .await
            .unwrap();
        let pool = JsWorkerPool::from_runtime(
            miniapps_dir,
            PathBuf::from("worker-host.js"),
            DetectedRuntime {
                kind: RuntimeKind::Node,
                path: PathBuf::from("node"),
                version: "v20.0.0".to_string(),
            },
            None,
        );
        let port: &dyn SparkRuntimePort = &pool;

        let runtime = port.detect_runtime().await.unwrap().unwrap();
        assert_eq!(runtime.kind, RuntimeKind::Node);
        assert_eq!(runtime.version, "v20.0.0");

        let result = port
            .install_deps(SparkInstallDepsRequest {
                app_id: app_id.to_string(),
                dependencies: vec![NpmDep {
                    name: "lodash".to_string(),
                    version: "^4.17.21".to_string(),
                }],
            })
            .await
            .unwrap();
        assert!(result.success);
        assert!(result.stdout.is_empty());
        assert!(result.stderr.is_empty());
    }

    #[tokio::test]
    async fn install_deps_in_dir_noops_without_package_json() {
        let root = TestTempDir::new("openbitfun-Spark-runtime-draft-port");
        let miniapps_dir = root.path().join("miniapps");
        let draft_dir = miniapps_dir
            .join(".drafts")
            .join("demo_app")
            .join("draft_1");
        tokio::fs::create_dir_all(&draft_dir).await.unwrap();
        let pool = JsWorkerPool::from_runtime(
            miniapps_dir,
            PathBuf::from("worker-host.js"),
            DetectedRuntime {
                kind: RuntimeKind::Node,
                path: PathBuf::from("node"),
                version: "v20.0.0".to_string(),
            },
            None,
        );

        let result = pool
            .install_deps_in_dir(
                &draft_dir,
                &[NpmDep {
                    name: "lodash".to_string(),
                    version: "^4.17.21".to_string(),
                }],
            )
            .await
            .unwrap();
        assert!(result.success);
        assert!(result.stdout.is_empty());
        assert!(result.stderr.is_empty());
    }

    #[test]
    fn worker_admission_drains_idle_before_reusing_matching_revision() {
        assert_eq!(
            plan_existing_worker_admission("rev-a", "rev-a", true),
            ExistingWorkerAdmission::DrainIdle
        );
        assert_eq!(
            plan_existing_worker_admission("rev-a", "rev-a", false),
            ExistingWorkerAdmission::Reuse
        );
        assert_eq!(
            plan_existing_worker_admission("rev-a", "rev-b", false),
            ExistingWorkerAdmission::ReplaceStaleRevision
        );
    }

    #[tokio::test]
    async fn security_worker_pool_rejects_traversal_app_ids() {
        let root = tempfile::tempdir().unwrap();
        let pool = JsWorkerPool::from_runtime(
            root.path().to_path_buf(),
            root.path().join("worker_host.js"),
            DetectedRuntime {
                kind: RuntimeKind::Node,
                path: PathBuf::from("node"),
                version: "v20.0.0".to_string(),
            },
            None,
        );
        for bad_id in [
            "..",
            "../outside",
            "a/b",
            "a\\b",
            ".hidden",
            "C:evil",
            "CON",
            "nul",
            "PRN.txt",
            "COM1",
            "lpt9",
        ] {
            assert!(
                pool.get_or_spawn(bad_id, "rev-1", "{}", None).await.is_err(),
                "get_or_spawn must reject '{bad_id}'"
            );
            assert!(
                pool.install_deps(bad_id, &[]).await.is_err(),
                "install_deps must reject '{bad_id}'"
            );
            assert!(!pool.has_installed_deps(bad_id));
        }
    }
}

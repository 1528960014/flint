//! JS Worker — single child process (Bun/Node) with stdin/stderr JSON-RPC.

use crate::process::ProcessTree;
use crate::runtime::DetectedRuntime;
use serde_json::Value;
use std::collections::HashMap;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::ChildStdin;
use tokio::sync::{oneshot, Mutex};

type JsWorkerResponse = Result<Value, String>;
type PendingResponseSender = oneshot::Sender<JsWorkerResponse>;
type PendingResponseMap = HashMap<String, PendingResponseSender>;
pub type SparkWorkerEventFuture<'a> = Pin<Box<dyn Future<Output = ()> + Send + 'a>>;

#[derive(Debug, Clone)]
pub struct SparkWorkerEvent {
    pub app_id: String,
    pub event: String,
    pub data: Value,
}

pub trait SparkWorkerEventSink: Send + Sync {
    fn emit_worker_event<'a>(&'a self, event: SparkWorkerEvent) -> SparkWorkerEventFuture<'a>;
}

pub type SharedSparkWorkerEventSink = Arc<dyn SparkWorkerEventSink>;

struct WorkerState {
    child: Option<ProcessTree>,
    pending: PendingResponseMap,
}

impl WorkerState {
    fn retire(&mut self) -> Option<ProcessTree> {
        self.pending.clear(); // wake every outstanding RPC
        self.child.take()
    }
}

// Separate from the pool's RPC mutex: stop/eviction must not wait behind a
// worker that is blocked writing stdin or never returns a response.
#[derive(Clone)]
pub(crate) struct WorkerProcess {
    state: Arc<StdMutex<WorkerState>>,
    reader: tokio::task::AbortHandle,
}

impl WorkerProcess {
    pub(crate) fn is_running(&self) -> bool {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).child.is_some()
    }

    fn take_child(&self) -> Option<ProcessTree> {
        self.reader.abort();
        self.state.lock().unwrap_or_else(|e| e.into_inner()).retire()
    }

    pub(crate) fn stop_now(&self) {
        drop(self.take_child());
    }

    pub(crate) async fn stop(&self) {
        if let Some(child) = self.take_child() {
            if let Err(err) = child.terminate().await {
                log::warn!("Could not terminate Spark worker: {err}");
            }
        }
    }
}

struct InterruptedCall<'a>(Option<&'a WorkerProcess>);

impl Drop for InterruptedCall<'_> {
    fn drop(&mut self) {
        if let Some(process) = self.0 {
            process.stop_now();
        }
    }
}

/// Single JS Worker process: stdin for requests, stderr for RPC responses.
pub struct JsWorker {
    pub(crate) process: WorkerProcess,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    last_activity: Arc<AtomicI64>,
}

impl Drop for JsWorker {
    fn drop(&mut self) {
        self.process.stop_now();
    }
}

impl JsWorker {
    /// Spawn Worker process: `runtime_path worker_host_path '<policy_json>'` with cwd = app_dir.
    /// The `app_id` is used as the source identifier when emitting worker events.
    pub async fn spawn(
        runtime: &DetectedRuntime,
        worker_host_path: &Path,
        app_dir: &Path,
        policy_json: &str,
        app_id: String,
        event_sink: Option<SharedSparkWorkerEventSink>,
    ) -> Result<Self, String> {
        let mut cmd = crate::process::create_tokio_command(&runtime.path);
        cmd.arg(worker_host_path)
            .arg(policy_json)
            .current_dir(app_dir)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped());
        let mut child = ProcessTree::spawn(&mut cmd)
            .map_err(|e| format!("Failed to spawn JS Worker: {}", e))?;

        let stdin_handle = child.child_mut().stdin.take().ok_or("No stdin")?;
        let stdin = Arc::new(Mutex::new(Some(stdin_handle)));
        let storage_stdin = Arc::clone(&stdin);
        let storage_path = app_dir.join(crate::storage_layout::STORAGE_JSON);
        let stderr = child.child_mut().stderr.take().ok_or("No stderr")?;

        let state = Arc::new(StdMutex::new(WorkerState {
            child: Some(child),
            pending: PendingResponseMap::new(),
        }));
        let last_activity = Arc::new(AtomicI64::new(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as i64,
        ));

        let reader_state = Arc::clone(&state);
        let last_activity_clone = last_activity.clone();
        let reader = tokio::spawn(async move {
            let reader = BufReader::new(stderr);
            let mut lines = reader.lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if line.is_empty() {
                    continue;
                }
                let _ = last_activity_clone.try_update(Ordering::SeqCst, Ordering::SeqCst, |_| {
                    Some(
                        std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_millis() as i64,
                    )
                });
                let msg: Value = match serde_json::from_str(&line) {
                    Ok(v) => v,
                    Err(_) => continue,
                };

                if msg.get("hostRequest").and_then(Value::as_str) == Some("storage") {
                    let result = async {
                        let key = msg["params"]["key"]
                            .as_str()
                            .ok_or("Storage key must be a string".to_string())?;
                        match msg["method"].as_str() {
                            Some("storage.get") => {
                                Ok(crate::storage::read_storage_file(&storage_path)
                                    .await
                                    .map_err(|e| e.to_string())?
                                    .get(key)
                                    .cloned()
                                    .unwrap_or(Value::Null))
                            }
                            Some("storage.set") => {
                                crate::storage::update_storage_file(
                                    &storage_path,
                                    key,
                                    msg["params"]["value"].clone(),
                                )
                                .await
                                .map_err(|e| e.to_string())?;
                                Ok(Value::Null)
                            }
                            _ => Err("Unsupported framework storage method".to_string()),
                        }
                    }
                    .await;
                    let response = match result {
                        Ok(value) => serde_json::json!({"hostResponse":msg["id"],"result":value}),
                        Err(error) => serde_json::json!({"hostResponse":msg["id"],"error":error}),
                    };
                    if let Some(stdin) = storage_stdin.lock().await.as_mut() {
                        let _ = stdin.write_all(format!("{response}\n").as_bytes()).await;
                        let _ = stdin.flush().await;
                    }
                    continue;
                }
                // Lines with an `id` are RPC responses — route to the pending map.
                let id = msg.get("id").and_then(Value::as_str).map(String::from);
                if let Some(id) = id {
                    let result = if let Some(err) = msg.get("error") {
                        let msg = err
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("RPC error");
                        Err(msg.to_string())
                    } else {
                        msg.get("result")
                            .cloned()
                            .ok_or_else(|| "Missing result".to_string())
                    };
                    let mut guard = reader_state.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(tx) = guard.pending.remove(&id) {
                        let _ = tx.send(result);
                    }
                    continue;
                }

                // Lines with an `event` field (no `id`) are push events from the Worker.
                if let Some(event_name) = msg.get("event").and_then(Value::as_str) {
                    let Some(sink) = event_sink.as_ref() else {
                        continue;
                    };
                    let data = msg.get("data").cloned().unwrap_or(Value::Null);
                    sink.emit_worker_event(SparkWorkerEvent {
                        app_id: app_id.clone(),
                        event: event_name.to_string(),
                        data,
                    })
                    .await;
                }
            }
            // A closed protocol stream can no longer service calls. Do not
            // keep dead workers cached until the idle sweep (or RPC timeout).
            let child = reader_state.lock().unwrap_or_else(|e| e.into_inner()).retire();
            drop(child);
        });

        Ok(Self {
            process: WorkerProcess { state, reader: reader.abort_handle() },
            stdin,
            last_activity,
        })
    }

    /// Send a JSON-RPC request and wait for the response (with timeout).
    pub async fn call(
        &self,
        method: &str,
        params: Value,
        timeout_ms: u64,
    ) -> Result<Value, String> {
        let id = format!("rpc-{}", uuid::Uuid::new_v4());
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let line = serde_json::to_string(&request).map_err(|e| e.to_string())? + "\n";

        let (tx, rx) = oneshot::channel();
        {
            let mut state = self.process.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.child.is_none() {
                return Err("Worker stopped".to_string());
            }
            state.pending.insert(id, tx);
        }
        // There is no per-request cancel protocol. Once admitted, a dropped
        // call cannot safely return this worker to the pool.
        let mut interrupted = InterruptedCall(Some(&self.process));
        self.last_activity.store(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as i64,
            Ordering::SeqCst,
        );

        let rpc = async {
            {
                let mut guard = self.stdin.lock().await;
                let stdin = guard.as_mut().ok_or("Worker stdin closed")?;
                stdin.write_all(line.as_bytes()).await.map_err(|e| e.to_string())?;
                stdin.flush().await.map_err(|e| e.to_string())?;
            }
            rx.await.map_err(|_| "Worker dropped response".to_string())
        };
        let err = match tokio::time::timeout(Duration::from_millis(timeout_ms), rpc).await {
            Ok(Ok(reply)) => {
                interrupted.0 = None; // an application-level RPC error is a valid reply too
                return reply;
            }
            Ok(Err(err)) => err,
            Err(_) => format!("Worker call timeout ({}ms)", timeout_ms),
        };
        self.process.stop().await;
        Err(err)
    }

    /// Last activity timestamp (millis since epoch).
    pub fn last_activity_ms(&self) -> i64 {
        self.last_activity.load(Ordering::SeqCst)
    }

    /// Kill the managed worker tree and reap its leader.
    pub async fn kill(&mut self) {
        self.process.stop().await;
    }
}

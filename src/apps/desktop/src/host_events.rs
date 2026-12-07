//! Host-agnostic desktop event emission boundary.
//!
//! Decouples backend services from `tauri::Emitter` so the same business
//! modules can run inside Tauri today and inside a standalone `flint-daemon`
//! sidecar (for the Electron desktop shell) tomorrow without changing event
//! names or payload schemas.

use serde::{Deserialize, Serialize};
use std::sync::{Arc, OnceLock, RwLock};
use tauri::Emitter;
use tokio::sync::broadcast;

const DAEMON_EVENT_BUS_CAPACITY: usize = 1024;

/// Canonical wire envelope emitted to any desktop shell (Tauri or Electron
/// sidecar daemon).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HostEventEnvelope {
    pub event: String,
    pub payload: serde_json::Value,
}

/// Transport-neutral sink for host-to-UI events.
pub trait HostEventSink: Send + Sync {
    fn emit_json(&self, event: &str, payload: serde_json::Value) -> Result<(), String>;
}

/// Tauri-backed sink installed by `openbitfun-desktop` during Tauri `setup()`.
pub struct TauriHostEventSink {
    app: tauri::AppHandle,
}

impl TauriHostEventSink {
    pub fn new(app: tauri::AppHandle) -> Self {
        Self { app }
    }
}

impl HostEventSink for TauriHostEventSink {
    fn emit_json(&self, event: &str, payload: serde_json::Value) -> Result<(), String> {
        self.app
            .emit(event, payload)
            .map_err(|error| error.to_string())
    }
}

/// Broadcast-backed sink used by `flint-daemon` (Electron sidecar) and tests.
pub struct BroadcastHostEventSink {
    sender: broadcast::Sender<HostEventEnvelope>,
}

impl BroadcastHostEventSink {
    pub fn new(capacity: usize) -> Self {
        let (sender, _) = broadcast::channel(capacity.max(16));
        Self { sender }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<HostEventEnvelope> {
        self.sender.subscribe()
    }
}

impl HostEventSink for BroadcastHostEventSink {
    fn emit_json(&self, event: &str, payload: serde_json::Value) -> Result<(), String> {
        if self.sender.receiver_count() > 0 {
            let _ = self.sender.send(HostEventEnvelope {
                event: event.to_string(),
                payload,
            });
        }
        Ok(())
    }
}

static GLOBAL_SINK: OnceLock<RwLock<Option<Arc<dyn HostEventSink>>>> = OnceLock::new();
static GLOBAL_TAP: OnceLock<broadcast::Sender<HostEventEnvelope>> = OnceLock::new();

fn sink_slot() -> &'static RwLock<Option<Arc<dyn HostEventSink>>> {
    GLOBAL_SINK.get_or_init(|| RwLock::new(None))
}

fn tap_sender() -> &'static broadcast::Sender<HostEventEnvelope> {
    GLOBAL_TAP.get_or_init(|| {
        let (tx, _) = broadcast::channel(DAEMON_EVENT_BUS_CAPACITY);
        tx
    })
}

/// Install or replace the active process-wide [`HostEventSink`].
pub fn install_host_event_sink(sink: Arc<dyn HostEventSink>) {
    if let Ok(mut guard) = sink_slot().write() {
        *guard = Some(sink);
    }
}

/// Convenience installer for the Tauri desktop host.
pub fn install_tauri_host_event_sink(app: tauri::AppHandle) {
    install_host_event_sink(Arc::new(TauriHostEventSink::new(app)));
}

/// Subscribe to a mirror of all events emitted through [`emit_host_event`] /
/// [`emit_host_event_or_tauri`]. Used by Electron/daemon bridges and tests.
pub fn subscribe_host_events() -> broadcast::Receiver<HostEventEnvelope> {
    tap_sender().subscribe()
}

fn current_sink() -> Option<Arc<dyn HostEventSink>> {
    sink_slot().read().ok().and_then(|guard| guard.clone())
}

fn publish_to_tap(event: &str, payload: &serde_json::Value) {
    let sender = tap_sender();
    if sender.receiver_count() > 0 {
        let _ = sender.send(HostEventEnvelope {
            event: event.to_string(),
            payload: payload.clone(),
        });
    }
}

/// Emit a host event through the installed [`HostEventSink`] (and any active
/// daemon tap subscribers).
pub fn emit_host_event<S: Serialize + ?Sized>(event: &str, payload: &S) -> Result<(), String> {
    let value = serde_json::to_value(payload)
        .map_err(|error| format!("Failed to serialize host event '{event}': {error}"))?;
    publish_to_tap(event, &value);
    if let Some(sink) = current_sink() {
        sink.emit_json(event, value)
    } else {
        Err(format!(
            "No HostEventSink installed while emitting '{event}'"
        ))
    }
}

/// Emit a host event through the installed [`HostEventSink`], falling back to
/// `app.emit(event, payload)` if called before `setup()` or inside an isolated
/// Tauri harness.
pub fn emit_host_event_or_tauri<S: Serialize + ?Sized>(
    app: &tauri::AppHandle,
    event: &str,
    payload: &S,
) -> Result<(), String> {
    if let Some(sink) = current_sink() {
        let value = serde_json::to_value(payload)
            .map_err(|error| format!("Failed to serialize host event '{event}': {error}"))?;
        publish_to_tap(event, &value);
        return sink.emit_json(event, value);
    }

    if tap_sender().receiver_count() > 0 {
        if let Ok(value) = serde_json::to_value(payload) {
            publish_to_tap(event, &value);
        }
    }

    app.emit(event, payload).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct MemorySink {
        events: Mutex<Vec<HostEventEnvelope>>,
    }

    impl MemorySink {
        fn new() -> Self {
            Self {
                events: Mutex::new(Vec::new()),
            }
        }
    }

    impl HostEventSink for MemorySink {
        fn emit_json(&self, event: &str, payload: serde_json::Value) -> Result<(), String> {
            self.events.lock().unwrap().push(HostEventEnvelope {
                event: event.to_string(),
                payload,
            });
            Ok(())
        }
    }

    #[test]
    fn broadcast_sink_delivers_typed_json_envelopes() {
        let sink = BroadcastHostEventSink::new(16);
        let mut rx = sink.subscribe();

        sink.emit_json("flint://ready", serde_json::json!({ "ok": true }))
            .expect("emit succeeds");

        let received = rx.try_recv().expect("envelope delivered");
        assert_eq!(received.event, "flint://ready");
        assert_eq!(received.payload, serde_json::json!({ "ok": true }));
    }

    #[test]
    fn global_hub_routes_to_installed_sink_and_tap() {
        let sink = Arc::new(MemorySink::new());
        let previous = current_sink();
        install_host_event_sink(sink.clone());

        let mut tap_rx = subscribe_host_events();
        emit_host_event("flint://wave3", &serde_json::json!({ "step": 1 }))
            .expect("global emit succeeds");

        let recorded = sink.events.lock().unwrap().clone();
        assert_eq!(recorded.len(), 1);
        assert_eq!(recorded[0].event, "flint://wave3");
        assert_eq!(recorded[0].payload, serde_json::json!({ "step": 1 }));

        let tapped = tap_rx.try_recv().expect("tap received event");
        assert_eq!(tapped.event, "flint://wave3");
        assert_eq!(tapped.payload, serde_json::json!({ "step": 1 }));

        if let Ok(mut guard) = sink_slot().write() {
            *guard = previous;
        }
    }
}

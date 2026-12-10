//! Per-transport evidence, observed before the SDK queues a session notification.
//! In particular, completion after EndTurn must not wait for another prompt.
mod agy;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agent_client_protocol::jsonrpcmsg::{Message, Params};
use serde_json::Value;
use tokio::time::Instant;

// An adapter can lose a terminal update without closing its transport. Only a
// real update for that call can extend this backstop; pool scans never do.
const ORPHAN_GRACE: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Default)]
pub(in crate::client) struct ConnectionActivity {
    state: Mutex<State>,
    agy: bool,
}

#[derive(Default)]
struct State {
    closed: bool,
    sessions: HashMap<String, LiveSession>,
}

#[derive(Default)]
struct LiveSession {
    owners: usize,
    calls: HashMap<String, Call>,
    managed: agy::Managed,
}

struct Call {
    expires: Instant,
    operation: Option<agy::Operation>,
}

impl State {
    fn count(&mut self) -> usize {
        let now = Instant::now();
        self.sessions
            .values_mut()
            .map(|session| {
                session.calls.retain(|_, call| call.expires > now);
                session.calls.len() + session.managed.count(now)
            })
            .sum()
    }
}

pub(super) struct Attachment {
    activity: Arc<ConnectionActivity>,
    session: String,
}

impl Drop for Attachment {
    fn drop(&mut self) {
        let mut state = self.activity.state.lock().unwrap();
        if let Some(live) = state.sessions.get_mut(&self.session) {
            live.owners -= 1;
            if live.owners == 0 {
                state.sessions.remove(&self.session);
            }
        }
    }
}

impl ConnectionActivity {
    pub(super) fn new(agy: bool) -> Self {
        Self {
            agy,
            ..Self::default()
        }
    }

    // Register only *after* session/load replay is fenced. A previous process'
    // unfinished tool in saved history is not evidence on this transport.
    pub(super) fn attach(self: &Arc<Self>, session: &str) -> Attachment {
        let mut state = self.state.lock().unwrap();
        if !state.closed {
            state.sessions.entry(session.to_owned()).or_default().owners += 1;
        }
        Attachment {
            activity: self.clone(),
            session: session.to_owned(),
        }
    }

    pub(in crate::client) fn observe(&self, message: &Message) {
        let Message::Request(request) = message else {
            return;
        };
        if !request.is_notification() || request.method != "session/update" {
            return;
        }
        let Some(Params::Object(params)) = &request.params else {
            return;
        };
        let (Some(sid), Some(update)) = (
            params.get("sessionId").and_then(Value::as_str),
            params.get("update"),
        ) else {
            return;
        };
        let kind = update.get("sessionUpdate").and_then(Value::as_str);
        if !matches!(kind, Some("tool_call" | "tool_call_update")) {
            return;
        }
        let Some(id) = update
            .get("toolCallId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return;
        };
        let mut state = self.state.lock().unwrap();
        let Some(live) = state.sessions.get_mut(sid) else {
            return;
        };
        let expires = Instant::now() + ORPHAN_GRACE;
        let operation = if self.agy {
            let reporter = live.managed.reporter(id, expires);
            agy::Operation::from_update(update, reporter, &live.managed)
        } else {
            None
        };
        let status = update.get("status").and_then(Value::as_str);
        match status {
            Some("completed" | "failed" | "cancelled") => {
                let previous = live.calls.remove(id);
                if status == Some("completed") {
                    if let Some(op) = previous.and_then(|call| call.operation).or(operation) {
                        op.completed(sid, update, &mut live.managed, expires);
                    }
                }
            }
            Some("in_progress" | "pending") | None
                if status.is_some() || kind == Some("tool_call") || live.calls.contains_key(id) =>
            {
                // Omitted initial status defaults to Pending. A partial update
                // of an unknown call is not evidence that a new call started.
                let call = live.calls.entry(id.to_owned()).or_insert(Call {
                    expires,
                    operation: None,
                });
                call.expires = expires;
                if call.operation.is_none() {
                    call.operation = operation;
                }
            }
            _ => {}
        }
    }

    pub(super) fn active_count(&self) -> usize {
        self.state.lock().unwrap().count()
    }

    // Linearization point shared with observation: no task admitted between
    // the final idle check and committing to stop this particular instance.
    pub(super) fn claim_stop(&self, idle_only: bool) -> Option<usize> {
        let mut state = self.state.lock().unwrap();
        let count = state.count();
        if state.closed || (idle_only && count != 0) {
            return None;
        }
        state.closed = true;
        state.sessions.clear();
        Some(count)
    }
}

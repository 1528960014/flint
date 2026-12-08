//! Pi-inspired dual mid-turn input queue (`Steering` vs `FollowUp`) + cancellation handle.
//!
//! - **Steering**: drained at the tool-batch boundary right before the next model call so the user
//!   can redirect an active loop without aborting an in-flight write tool mid-mutation.
//! - **Follow-up**: drained only after the active turn naturally settles, enabling smooth chaining
//!   of queued tasks without disturbing the current tool loop.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::Value;
use tokio_util::sync::CancellationToken;

/// One queued user message (text + optional inline image parts).
#[derive(Debug, Clone)]
pub struct QueuedInput {
    pub id: String,
    pub text: String,
    pub images: Vec<Value>,
}

impl QueuedInput {
    pub fn new(text: impl Into<String>, images: Vec<Value>) -> Self {
        Self {
            id: uuid::Uuid::new_v4().simple().to_string(),
            text: text.into(),
            images,
        }
    }
}

/// Thread-safe concurrent control handle shared between the host UI and a running `KernelSession`.
#[derive(Clone, Default)]
pub struct DualInputQueue {
    steering: Arc<Mutex<VecDeque<QueuedInput>>>,
    follow_up: Arc<Mutex<VecDeque<QueuedInput>>>,
    cancel: Arc<Mutex<CancellationToken>>,
    cancel_epoch: Arc<AtomicU64>,
}

impl DualInputQueue {
    pub fn new() -> Self {
        Self {
            steering: Arc::new(Mutex::new(VecDeque::new())),
            follow_up: Arc::new(Mutex::new(VecDeque::new())),
            cancel: Arc::new(Mutex::new(CancellationToken::new())),
            cancel_epoch: Arc::new(AtomicU64::new(0)),
        }
    }

    /// Enqueue a mid-turn steering message (delivered before the next model round).
    pub fn push_steering(&self, text: impl Into<String>, images: Vec<Value>) -> String {
        let item = QueuedInput::new(text, images);
        let id = item.id.clone();
        if let Ok(mut q) = self.steering.lock() {
            q.push_back(item);
        }
        id
    }

    /// Enqueue a follow-up prompt (delivered only after the current turn naturally settles).
    pub fn push_follow_up(&self, text: impl Into<String>, images: Vec<Value>) -> String {
        let item = QueuedInput::new(text, images);
        let id = item.id.clone();
        if let Ok(mut q) = self.follow_up.lock() {
            q.push_back(item);
        }
        id
    }

    /// Drain all pending steering inputs in FIFO order.
    pub fn drain_steering(&self) -> Vec<QueuedInput> {
        self.steering
            .lock()
            .map(|mut q| q.drain(..).collect())
            .unwrap_or_default()
    }

    /// Pop the next queued follow-up task (FIFO) after turn settlement.
    pub fn pop_follow_up(&self) -> Option<QueuedInput> {
        self.follow_up.lock().ok().and_then(|mut q| q.pop_front())
    }

    pub fn pending_steering_count(&self) -> usize {
        self.steering.lock().map(|q| q.len()).unwrap_or(0)
    }

    pub fn pending_follow_up_count(&self) -> usize {
        self.follow_up.lock().map(|q| q.len()).unwrap_or(0)
    }

    /// Immediately cancel the active model call or running tool batch and clear queued inputs.
    pub fn cancel(&self) {
        if let Ok(tok) = self.cancel.lock() {
            self.cancel_epoch.fetch_add(1, Ordering::SeqCst);
            tok.cancel();
        }
        if let Ok(mut q) = self.steering.lock() {
            q.clear();
        }
        if let Ok(mut q) = self.follow_up.lock() {
            q.clear();
        }
    }

    /// Current monotonic cancellation generation (incremented on every [`Self::cancel`] call).
    pub fn cancel_epoch(&self) -> u64 {
        self.cancel_epoch.load(Ordering::SeqCst)
    }

    /// Replace the cancellation token at the start of a new interactive turn.
    pub fn reset_cancel(&self) -> CancellationToken {
        let fresh = CancellationToken::new();
        if let Ok(mut tok) = self.cancel.lock() {
            *tok = fresh.clone();
        }
        fresh
    }

    /// Atomically replace the cancellation token only if no [`Self::cancel`] occurred since
    /// `expected_epoch`. If a cancel arrived in the meantime, returns an already-cancelled token
    /// so startup cancellation is never swallowed.
    pub fn reset_cancel_since(&self, expected_epoch: u64) -> CancellationToken {
        let fresh = CancellationToken::new();
        if let Ok(mut tok) = self.cancel.lock() {
            if self.cancel_epoch.load(Ordering::SeqCst) != expected_epoch {
                fresh.cancel();
                return fresh;
            }
            *tok = fresh.clone();
        }
        fresh
    }

    pub fn current_token(&self) -> CancellationToken {
        self.cancel
            .lock()
            .map(|t| t.clone())
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steering_and_follow_up_queues_are_isolated_and_fifo() {
        let q = DualInputQueue::new();
        q.push_steering("redirect 1", vec![]);
        q.push_steering("redirect 2", vec![]);
        q.push_follow_up("next task 1", vec![]);
        q.push_follow_up("next task 2", vec![]);

        assert_eq!(q.pending_steering_count(), 2);
        assert_eq!(q.pending_follow_up_count(), 2);

        let steered = q.drain_steering();
        assert_eq!(steered.len(), 2);
        assert_eq!(steered[0].text, "redirect 1");
        assert_eq!(steered[1].text, "redirect 2");
        assert_eq!(q.pending_steering_count(), 0);
        // Follow-up queue remains untouched until turn settles.
        assert_eq!(q.pending_follow_up_count(), 2);

        assert_eq!(q.pop_follow_up().unwrap().text, "next task 1");
        assert_eq!(q.pop_follow_up().unwrap().text, "next task 2");
        assert!(q.pop_follow_up().is_none());
    }

    #[test]
    fn cancel_clears_steering_and_follow_up_and_preserves_startup_cancel() {
        let q = DualInputQueue::new();
        q.push_steering("redirect", vec![]);
        q.push_follow_up("follow-up", vec![]);
        let epoch_before = q.cancel_epoch();

        q.cancel();
        assert_eq!(q.pending_steering_count(), 0);
        assert_eq!(q.pending_follow_up_count(), 0);
        assert_eq!(q.cancel_epoch(), epoch_before + 1);

        // Startup cancel must not be swallowed when arming against the pre-cancel epoch.
        let stale_tok = q.reset_cancel_since(epoch_before);
        assert!(stale_tok.is_cancelled());

        // Arming with the current epoch succeeds with a live uncancelled token.
        let fresh_epoch = q.cancel_epoch();
        let live_tok = q.reset_cancel_since(fresh_epoch);
        assert!(!live_tok.is_cancelled());
        q.cancel();
        assert!(live_tok.is_cancelled());
    }
}

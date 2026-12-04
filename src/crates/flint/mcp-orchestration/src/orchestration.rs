//! Flint orchestration state that is independent of the desktop transport.

use std::collections::{HashMap, VecDeque};

use serde::Serialize;

/// The native runtime already owns its turn queue and round injection buffer.
/// This queue holds ACP follow-ups, which cannot overlap `session/prompt` calls.
#[derive(Debug)]
pub struct TurnQueueManager<T>(HashMap<String, VecDeque<T>>);

impl<T> Default for TurnQueueManager<T> {
    fn default() -> Self {
        Self(HashMap::new())
    }
}

impl<T> TurnQueueManager<T> {
    pub fn list(&self, session: &str) -> impl Iterator<Item = &T> {
        self.0.get(session).into_iter().flatten()
    }

    pub fn session_of(&self, mut matches: impl FnMut(&T) -> bool) -> Option<&str> {
        self.0
            .iter()
            .find_map(|(session, queue)| queue.iter().any(&mut matches).then_some(session.as_str()))
    }

    pub fn enqueue(&mut self, session: String, entry: T, steer: bool) {
        let queue = self.0.entry(session).or_default();
        if steer {
            queue.push_front(entry);
        } else {
            queue.push_back(entry);
        }
    }

    pub fn take(&mut self, session: &str, matches: impl FnMut(&T) -> bool) -> Option<T> {
        let queue = self.0.get_mut(session)?;
        let index = queue.iter().position(matches)?;
        let entry = queue.remove(index);
        if queue.is_empty() {
            self.0.remove(session);
        }
        entry
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkerStatus {
    Starting,
    Working,
    Waiting,
    Completed,
    Failed,
    Interrupted,
    Stopped,
}

impl WorkerStatus {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Completed | Self::Failed | Self::Interrupted | Self::Stopped
        )
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Working => "working",
            Self::Waiting => "waiting",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Interrupted => "interrupted",
            Self::Stopped => "stopped",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlintBackgroundWorker {
    pub id: String,
    pub item_id: Option<String>,
    pub title: String,
    pub status: WorkerStatus,
    pub session_id: Option<String>,
    pub workspace_id: Option<String>,
    pub worktree_path: Option<String>,
    pub branch: Option<String>,
    pub engine: String,
    pub last_report: Option<String>,
    pub started_at: String,
    pub updated_at: String,
}

impl FlintBackgroundWorker {
    pub fn transition(&mut self, status: WorkerStatus, report: Option<String>) -> bool {
        use WorkerStatus::*;
        if self.status == status || self.status.is_terminal() || status == Starting {
            return false;
        }
        self.status = status;
        self.last_report = report.or_else(|| self.last_report.take());
        self.updated_at = chrono::Utc::now().to_rfc3339();
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queued_turns_dispatch_in_order_after_pending_steering_and_cancellation() {
        let mut queue = TurnQueueManager::default();
        queue.enqueue("a".into(), 1, false);
        queue.enqueue("b".into(), 6, false);
        queue.enqueue("a".into(), 2, false);
        queue.enqueue("a".into(), 3, false);
        queue.enqueue("a".into(), 4, true);
        assert_eq!(queue.take("a", |id| *id == 2), Some(2));
        assert_eq!(queue.take("a", |_| true), Some(4));
        assert_eq!(queue.take("a", |_| true), Some(1));
        assert_eq!(queue.take("a", |_| true), Some(3));
        assert_eq!(queue.take("a", |_| true), None);
        assert_eq!(queue.take("b", |_| true), Some(6));
    }

    #[test]
    fn terminal_worker_cannot_be_reopened_by_late_notifications() {
        let mut worker = FlintBackgroundWorker {
            id: "worker".into(),
            item_id: None,
            title: "Worker".into(),
            status: WorkerStatus::Starting,
            session_id: None,
            workspace_id: None,
            worktree_path: None,
            branch: None,
            engine: "Standard".into(),
            last_report: None,
            started_at: String::new(),
            updated_at: String::new(),
        };
        assert!(worker.transition(WorkerStatus::Working, None));
        assert!(worker.transition(WorkerStatus::Waiting, None));
        assert!(worker.transition(WorkerStatus::Failed, Some("offline".into())));
        assert!(!worker.transition(WorkerStatus::Working, None));
        assert_eq!(worker.last_report.as_deref(), Some("offline"));
    }
}

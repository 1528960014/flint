//! Phase 2 Autopilot finite-state machine & three hard circuit breakers.
//!
//! Deterministic, IO-free decision logic over the persisted `RoomAutopilotStateView` row:
//! 1. **Max-hop breaker** — a `handoff.dispatch` with `hop_index >= max_handoff_hops`
//!    (default 6, hard cap 20) is rejected and the run transitions to `stopped`.
//! 2. **Stagnation breaker** — a hop advance with NO new `artifact.ref` AND NO `item.op`
//!    progress since the previous hop increments `stagnation_count`; at 2 consecutive
//!    stagnant hops the run transitions to `paused_for_human`.
//! 3. **Human preemption** — any `SenderRole::Human` `chat.message`, or
//!    `autopilot.control(Pause|Stop)`, immediately moves a running Autopilot to
//!    `paused_for_human` / `stopped`.
//!
//! All transitions are total functions over `(state, event) -> (new_state, outcome)` so the
//! SQLite projection in `journal.rs` stays atomic and replay-deterministic.

use flint_collab_protocol::{AutopilotAction, SenderRole};
use serde::{Deserialize, Serialize};

/// Default maximum Autopilot handoff hops.
pub const DEFAULT_MAX_HANDOFF_HOPS: u32 = 6;
/// Hard upper bound for `max_handoff_hops` (never configurable beyond this).
pub const MAX_HANDOFF_HOPS_LIMIT: u32 = 20;
/// Consecutive stagnant hops before the stagnation breaker fires.
pub const STAGNATION_BREAKER_THRESHOLD: u32 = 2;

/// Clamp a requested `max_handoff_hops` into `1..=MAX_HANDOFF_HOPS_LIMIT`.
pub fn clamp_max_handoff_hops(requested: u32) -> u32 {
    requested.clamp(1, MAX_HANDOFF_HOPS_LIMIT)
}

/// Persisted lifecycle status of an Autopilot run (`room_autopilot_runs.status`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutopilotRunStatus {
    /// No run row exists yet for the room (idle).
    #[default]
    Idle,
    /// Actively driving handoff hops.
    Running,
    /// Paused pending explicit human resume (stagnation breaker / human pause / hop note).
    PausedForHuman,
    /// Terminal: stopped by human Stop or max-hop breaker.
    Stopped,
}

impl AutopilotRunStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Running => "running",
            Self::PausedForHuman => "paused_for_human",
            Self::Stopped => "stopped",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "running" => Self::Running,
            "paused_for_human" | "paused" => Self::PausedForHuman,
            "stopped" => Self::Stopped,
            _ => Self::Idle,
        }
    }

    pub fn is_active(self) -> bool {
        matches!(self, Self::Running)
    }
}

/// In-memory mirror of the persisted autopilot run row used by the pure FSM.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AutopilotState {
    pub autopilot_run_id: String,
    pub status: AutopilotRunStatus,
    pub goal: String,
    pub max_handoff_hops: u32,
    pub current_hop: u32,
    pub stagnation_count: u32,
    pub pause_reason: Option<String>,
}

impl AutopilotState {
    pub fn clamp_hops(&mut self) {
        if self.max_handoff_hops == 0 {
            self.max_handoff_hops = DEFAULT_MAX_HANDOFF_HOPS;
        }
        self.max_handoff_hops = clamp_max_handoff_hops(self.max_handoff_hops);
    }
}

/// The Autopilot-relevant event classes projected from the E2EE room ledger.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AutopilotEvent {
    /// `autopilot.control` from a room member.
    Control {
        action: AutopilotAction,
        autopilot_run_id: String,
        max_handoff_hops: Option<u32>,
        goal: Option<String>,
        sender_role: SenderRole,
    },
    /// `handoff.dispatch` advancing the hop counter.
    HandoffDispatch {
        autopilot_run_id: String,
        hop_index: u32,
        manual: bool,
    },
    /// `handoff.ack` — successful completion resets the stagnation counter.
    HandoffAckCompleted,
    /// `artifact.ref` produced real progress.
    ArtifactProgress,
    /// `item.op` produced real progress.
    ItemProgress,
    /// Human `chat.message` preempts the run.
    HumanChatMessage,
}

/// Outcome of applying one event to the FSM.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutopilotTransition {
    pub state: AutopilotState,
    /// True when the `handoff.dispatch` hop is accepted (within the max-hop breaker).
    pub hop_accepted: bool,
    /// Optional deterministic circuit-breaker reason to persist into `pause_reason`.
    pub breaker_reason: Option<String>,
}

impl AutopilotTransition {
    fn keep(state: AutopilotState) -> Self {
        Self {
            state,
            hop_accepted: true,
            breaker_reason: None,
        }
    }
}

/// Apply one event to the Autopilot state (hard-deterministic, fail-closed).
pub fn apply_autopilot_event(state: &AutopilotState, event: &AutopilotEvent) -> AutopilotTransition {
    let mut next = state.clone();
    next.clamp_hops();

    match event {
        AutopilotEvent::Control {
            action,
            autopilot_run_id,
            max_handoff_hops,
            goal,
            sender_role,
        } => match action {
            AutopilotAction::Start => {
                next.autopilot_run_id = autopilot_run_id.clone();
                next.status = AutopilotRunStatus::Running;
                next.goal = goal.clone().unwrap_or_default();
                next.max_handoff_hops = max_handoff_hops
                    .map(clamp_max_handoff_hops)
                    .unwrap_or(DEFAULT_MAX_HANDOFF_HOPS);
                next.current_hop = 0;
                next.stagnation_count = 0;
                next.pause_reason = None;
                AutopilotTransition::keep(next)
            }
            AutopilotAction::Pause => {
                if next.status == AutopilotRunStatus::Running {
                    next.status = AutopilotRunStatus::PausedForHuman;
                    next.pause_reason = Some("human_pause".to_string());
                }
                if next.autopilot_run_id.is_empty() {
                    next.autopilot_run_id = autopilot_run_id.clone();
                }
                AutopilotTransition::keep(next)
            }
            AutopilotAction::Resume => {
                if next.status == AutopilotRunStatus::PausedForHuman {
                    next.status = AutopilotRunStatus::Running;
                    next.stagnation_count = 0;
                    next.pause_reason = None;
                    if next.autopilot_run_id.is_empty() {
                        next.autopilot_run_id = autopilot_run_id.clone();
                    }
                }
                AutopilotTransition::keep(next)
            }
            AutopilotAction::Stop => {
                if next.status != AutopilotRunStatus::Idle {
                    next.status = AutopilotRunStatus::Stopped;
                    next.pause_reason = Some(if *sender_role == SenderRole::Human {
                        "human_stop".to_string()
                    } else {
                        "autopilot_stop".to_string()
                    });
                }
                if next.autopilot_run_id.is_empty() {
                    next.autopilot_run_id = autopilot_run_id.clone();
                }
                AutopilotTransition::keep(next)
            }
        },
        AutopilotEvent::HandoffDispatch {
            autopilot_run_id,
            hop_index,
            manual,
        } => {
            if next.status != AutopilotRunStatus::Running {
                // Dispatch events outside a running Autopilot never mutate state; the caller
                // still projects the handoff row itself.
                return AutopilotTransition::keep(next);
            }
            // Manual handoffs or dispatches belonging to a different run must never advance
            // the active Autopilot run's hop counter, stagnation counter, or breakers.
            if *manual
                || (!next.autopilot_run_id.is_empty() && autopilot_run_id != &next.autopilot_run_id)
            {
                return AutopilotTransition::keep(next);
            }
            // Breaker 1: max-hop circuit breaker (hard deterministic).
            if *hop_index >= next.max_handoff_hops {
                next.status = AutopilotRunStatus::Stopped;
                next.pause_reason = Some(format!(
                    "max_handoff_hops_exceeded (hop_index {hop_index} >= {})",
                    next.max_handoff_hops
                ));
                return AutopilotTransition {
                    state: next,
                    hop_accepted: false,
                    breaker_reason: Some("max_handoff_hops_exceeded".to_string()),
                };
            }
            // Breaker 2: stagnation circuit breaker.
            next.current_hop = (*hop_index).max(next.current_hop);
            next.stagnation_count += 1;
            if next.stagnation_count >= STAGNATION_BREAKER_THRESHOLD {
                next.status = AutopilotRunStatus::PausedForHuman;
                next.pause_reason = Some(format!(
                    "stagnation_breaker ({STAGNATION_BREAKER_THRESHOLD} hops without progress)"
                ));
                return AutopilotTransition {
                    state: next,
                    hop_accepted: false,
                    breaker_reason: Some("stagnation_breaker".to_string()),
                };
            }
            AutopilotTransition::keep(next)
        }
        AutopilotEvent::HandoffAckCompleted | AutopilotEvent::ArtifactProgress | AutopilotEvent::ItemProgress => {
            if next.status == AutopilotRunStatus::Running {
                next.stagnation_count = 0;
                next.pause_reason = None;
            }
            AutopilotTransition::keep(next)
        }
        AutopilotEvent::HumanChatMessage => {
            // Breaker 3: human preemption — humans always win immediately.
            if next.status == AutopilotRunStatus::Running {
                next.status = AutopilotRunStatus::PausedForHuman;
                next.pause_reason = Some("human_preemption".to_string());
            }
            AutopilotTransition::keep(next)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn running_state(hops: u32) -> AutopilotState {
        AutopilotState {
            autopilot_run_id: "ap_test".into(),
            status: AutopilotRunStatus::Running,
            goal: "ship".into(),
            max_handoff_hops: hops,
            current_hop: 0,
            stagnation_count: 0,
            pause_reason: None,
        }
    }

    #[test]
    fn max_hop_breaker_stops_run_and_rejects_hop() {
        let mut st = running_state(3);
        st.current_hop = 2;
        // hop_index == max -> rejected, stopped.
        let t = apply_autopilot_event(
            &st,
            &AutopilotEvent::HandoffDispatch {
                autopilot_run_id: "ap_test".into(),
                hop_index: 3,
                manual: false,
            },
        );
        assert!(!t.hop_accepted);
        assert_eq!(t.state.status, AutopilotRunStatus::Stopped);
        assert!(t.breaker_reason.as_deref().unwrap().contains("max_handoff_hops"));
        // hop_index < max still accepted.
        let t2 = apply_autopilot_event(
            &st,
            &AutopilotEvent::HandoffDispatch {
                autopilot_run_id: "ap_test".into(),
                hop_index: 2,
                manual: false,
            },
        );
        assert!(t2.hop_accepted);
        assert_eq!(t2.state.status, AutopilotRunStatus::Running);
    }

    #[test]
    fn clamp_bounds_max_hops_default_six_cap_twenty() {
        assert_eq!(clamp_max_handoff_hops(0), 1);
        assert_eq!(clamp_max_handoff_hops(6), 6);
        assert_eq!(clamp_max_handoff_hops(999), MAX_HANDOFF_HOPS_LIMIT);
        assert_eq!(DEFAULT_MAX_HANDOFF_HOPS, 6);
        let mut st = running_state(0);
        st.clamp_hops();
        assert_eq!(st.max_handoff_hops, DEFAULT_MAX_HANDOFF_HOPS);
    }

    #[test]
    fn stagnation_breaker_pauses_after_two_progressless_hops() {
        let st = running_state(20);
        let t1 = apply_autopilot_event(
            &st,
            &AutopilotEvent::HandoffDispatch {
                autopilot_run_id: "ap_test".into(),
                hop_index: 1,
                manual: false,
            },
        );
        assert!(t1.hop_accepted);
        assert_eq!(t1.state.stagnation_count, 1);
        let t2 = apply_autopilot_event(
            &t1.state,
            &AutopilotEvent::HandoffDispatch {
                autopilot_run_id: "ap_test".into(),
                hop_index: 2,
                manual: false,
            },
        );
        assert!(!t2.hop_accepted);
        assert_eq!(t2.state.status, AutopilotRunStatus::PausedForHuman);
        assert!(t2.breaker_reason.as_deref().unwrap().contains("stagnation"));
        // Artifact progress resets stagnation before the breaker fires.
        let st2 = running_state(20);
        let a = apply_autopilot_event(
            &st2,
            &AutopilotEvent::HandoffDispatch {
                autopilot_run_id: "ap_test".into(),
                hop_index: 1,
                manual: false,
            },
        );
        let b = apply_autopilot_event(&a.state, &AutopilotEvent::ArtifactProgress);
        assert_eq!(b.state.stagnation_count, 0);
        let c = apply_autopilot_event(
            &b.state,
            &AutopilotEvent::HandoffDispatch {
                autopilot_run_id: "ap_test".into(),
                hop_index: 2,
                manual: false,
            },
        );
        assert!(c.hop_accepted);
        assert_eq!(c.state.current_hop, 2);
    }

    #[test]
    fn manual_or_foreign_run_handoff_does_not_advance_active_autopilot_stagnation() {
        let mut st = running_state(3);
        st.current_hop = 1;
        st.stagnation_count = 1;

        let manual = apply_autopilot_event(
            &st,
            &AutopilotEvent::HandoffDispatch {
                autopilot_run_id: "ap_test".into(),
                hop_index: 99,
                manual: true,
            },
        );
        assert!(manual.hop_accepted);
        assert_eq!(manual.state, st);
        assert!(manual.breaker_reason.is_none());

        let foreign = apply_autopilot_event(
            &st,
            &AutopilotEvent::HandoffDispatch {
                autopilot_run_id: "ap_other_manual".into(),
                hop_index: 99,
                manual: false,
            },
        );
        assert!(foreign.hop_accepted);
        assert_eq!(foreign.state, st);
        assert!(foreign.breaker_reason.is_none());
    }

    #[test]
    fn human_preemption_and_control_transitions() {
        let st = running_state(6);
        let t = apply_autopilot_event(&st, &AutopilotEvent::HumanChatMessage);
        assert_eq!(t.state.status, AutopilotRunStatus::PausedForHuman);
        assert_eq!(t.state.pause_reason.as_deref(), Some("human_preemption"));

        // Resume restarts the run and clears stagnation.
        let r = apply_autopilot_event(
            &t.state,
            &AutopilotEvent::Control {
                action: AutopilotAction::Resume,
                autopilot_run_id: "ap_test".into(),
                max_handoff_hops: None,
                goal: None,
                sender_role: SenderRole::Human,
            },
        );
        assert_eq!(r.state.status, AutopilotRunStatus::Running);
        assert_eq!(r.state.stagnation_count, 0);

        // Human stop is terminal.
        let s = apply_autopilot_event(
            &r.state,
            &AutopilotEvent::Control {
                action: AutopilotAction::Stop,
                autopilot_run_id: "ap_test".into(),
                max_handoff_hops: None,
                goal: None,
                sender_role: SenderRole::Human,
            },
        );
        assert_eq!(s.state.status, AutopilotRunStatus::Stopped);
        assert_eq!(s.state.pause_reason.as_deref(), Some("human_stop"));

        // Start resets counters and honors clamped hops.
        let g = apply_autopilot_event(
            &s.state,
            &AutopilotEvent::Control {
                action: AutopilotAction::Start,
                autopilot_run_id: "ap_new".into(),
                max_handoff_hops: Some(99),
                goal: Some("go".into()),
                sender_role: SenderRole::Human,
            },
        );
        assert_eq!(g.state.status, AutopilotRunStatus::Running);
        assert_eq!(g.state.max_handoff_hops, MAX_HANDOFF_HOPS_LIMIT);
        assert_eq!(g.state.current_hop, 0);
        assert_eq!(g.state.autopilot_run_id, "ap_new");
    }
}

//! Shared `/btw` prompt helpers and compatibility exports for runtime tracking.

use crate::agentic::core::{InternalReminderKind, Message};
pub use crate::service::host_bridges::side_question::{
    btw_system_reminder, ActiveBtwTurn, BtwTurnWatch, SideQuestionRuntime, BTW_TURN_POLL_INTERVAL,
};

pub fn build_btw_user_input(question: &str) -> (String, Vec<Message>) {
    (
        question.trim().to_string(),
        vec![Message::internal_reminder(
            InternalReminderKind::SideQuestion,
            btw_system_reminder(),
        )],
    )
}

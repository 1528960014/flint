//! Flint automations: schedule and event triggers over a SQLite store.
//!
//! The schedule track reuses the existing scheduled-jobs runtime for timing;
//! [`AutomationEngine::fire_schedule`] is called when a job fires. The event
//! track is hosted here: ingress normalizes a webhook/GitHub delivery into
//! [`AutomationEvent`], [`EventMatcher`] filters automations, and the engine
//! claims a dedupe cursor before waking the bound item.

mod evaluator;
mod service;
mod store;
mod types;

#[cfg(test)]
mod tests;

pub use evaluator::{condition_matches, AutomationEngine, EventMatcher, ItemWakeSink};
pub use service::AutomationService;
pub use store::AutomationStore;
pub use types::*;

//! Portable contracts for user-question tool handlers.
//!
//! Lifted into `openbitfun-runtime-ports::user_questions` (Phase 5B-4d) so
//! `openbitfun-core`, `openbitfun-acp`, and legacy `openbitfun-agent-runtime`
//! share a single process-wide `USER_INPUT_MANAGER` singleton without
//! depending on `agent-runtime`.

pub use openbitfun_runtime_ports::user_questions::*;

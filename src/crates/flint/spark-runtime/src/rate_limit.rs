//! Spark per-app rate-limit rules shared by host bridge surfaces.

use std::collections::HashMap;

const RATE_LIMIT_WINDOW_MS: u64 = 60_000;
const MAX_TRACKED_RATE_LIMIT_APPS: usize = 512;
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MiniAppRateLimitSubject {
    Ai,
    Agent,
}

impl MiniAppRateLimitSubject {
    fn label(self) -> &'static str {
        match self {
            Self::Ai => "AI",
            Self::Agent => "Agent",
        }
    }

    fn unit(self) -> &'static str {
        match self {
            Self::Ai => "requests",
            Self::Agent => "runs",
        }
    }
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct MiniAppRateLimitState {
    entries: HashMap<String, (u32, u64)>,
}

impl MiniAppRateLimitState {
    pub fn check(
        &mut self,
        app_id: &str,
        rate_limit_per_minute: u32,
        now_ms: u64,
        subject: MiniAppRateLimitSubject,
    ) -> Result<(), String> {
        if rate_limit_per_minute == 0 {
            return Ok(());
        }
        if !self.entries.contains_key(app_id) && self.entries.len() >= MAX_TRACKED_RATE_LIMIT_APPS {
            self.entries
                .retain(|_, (_, window_start)| now_ms.saturating_sub(*window_start) < RATE_LIMIT_WINDOW_MS);
            if self.entries.len() >= MAX_TRACKED_RATE_LIMIT_APPS {
                if let Some(oldest_key) = self
                    .entries
                    .iter()
                    .min_by_key(|(_, (_, window_start))| *window_start)
                    .map(|(k, _)| k.clone())
                {
                    self.entries.remove(&oldest_key);
                }
            }
        }
        let entry = self
            .entries
            .entry(app_id.to_string())
            .or_insert((0, now_ms));
        if now_ms.saturating_sub(entry.1) >= RATE_LIMIT_WINDOW_MS {
            *entry = (1, now_ms);
        } else {
            entry.0 += 1;
            if entry.0 > rate_limit_per_minute {
                return Err(format!(
                    "{} rate limit exceeded: max {} {}/minute",
                    subject.label(),
                    rate_limit_per_minute,
                    subject.unit()
                ));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rate_limit_preserves_ai_and_agent_error_contracts() {
        let mut state = MiniAppRateLimitState::default();
        state
            .check("app", 2, 1000, MiniAppRateLimitSubject::Ai)
            .unwrap();
        state
            .check("app", 2, 2000, MiniAppRateLimitSubject::Ai)
            .unwrap();
        assert_eq!(
            state
                .check("app", 2, 3000, MiniAppRateLimitSubject::Ai)
                .unwrap_err(),
            "AI rate limit exceeded: max 2 requests/minute"
        );

        let mut state = MiniAppRateLimitState::default();
        state
            .check("app", 1, 1000, MiniAppRateLimitSubject::Agent)
            .unwrap();
        assert_eq!(
            state
                .check("app", 1, 2000, MiniAppRateLimitSubject::Agent)
                .unwrap_err(),
            "Agent rate limit exceeded: max 1 runs/minute"
        );
    }

    #[test]
    fn rate_limit_window_resets_after_one_minute() {
        let mut state = MiniAppRateLimitState::default();
        state
            .check("app", 1, 1000, MiniAppRateLimitSubject::Ai)
            .unwrap();
        state
            .check("app", 1, 61_000, MiniAppRateLimitSubject::Ai)
            .unwrap();
    }

    #[test]
    fn rate_limit_evicts_stale_and_bounds_tracked_apps() {
        let mut state = MiniAppRateLimitState::default();
        for idx in 0..(MAX_TRACKED_RATE_LIMIT_APPS + 40) {
            state
                .check(
                    &format!("app-{idx}"),
                    10,
                    1_000 + (idx as u64),
                    MiniAppRateLimitSubject::Ai,
                )
                .unwrap();
        }
        assert!(
            state.entries.len() <= MAX_TRACKED_RATE_LIMIT_APPS,
            "rate limit map exceeded cap: {}",
            state.entries.len()
        );

        // Advancing beyond one window clears expired entries on next unseen app insertion.
        let mut expiring = MiniAppRateLimitState::default();
        for idx in 0..MAX_TRACKED_RATE_LIMIT_APPS {
            expiring
                .check(&format!("old-{idx}"), 10, 1_000, MiniAppRateLimitSubject::Agent)
                .unwrap();
        }
        expiring
            .check("fresh-app", 10, 1_000 + RATE_LIMIT_WINDOW_MS + 1, MiniAppRateLimitSubject::Agent)
            .unwrap();
        assert_eq!(expiring.entries.len(), 1);
        assert!(expiring.entries.contains_key("fresh-app"));
    }
}

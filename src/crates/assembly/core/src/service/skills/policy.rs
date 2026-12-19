//! Compatibility re-export for mode-aware built-in skill policy.
//!
//! The provider-neutral owner lives in `openbitfun-agent-runtime`.

pub use crate::service::skills::contracts::resolve_builtin_default_enabled;

#[cfg(test)]
mod tests {
    use super::resolve_builtin_default_enabled;

    #[test]
    fn builtin_defaults_follow_mode_policies() {
        for skill in [
            "commit-push-pr",
            "fingerprint-browser",
            "plan-work",
            "spark-dev",
            "systematic-debugging",
            "test-and-review",
            "verify-before-completion",
            "writing-skills",
        ] {
            assert_eq!(
                resolve_builtin_default_enabled(skill, "Standard"),
                Some(true),
                "expected {skill} enabled in Standard mode"
            );
        }
        assert_eq!(
            resolve_builtin_default_enabled("plan-work", "DeepResearch"),
            Some(true)
        );
        assert_eq!(
            resolve_builtin_default_enabled("spark-dev", "DeepResearch"),
            Some(false)
        );
        assert_eq!(
            resolve_builtin_default_enabled("systematic-debugging", "SwarmWorker"),
            Some(true)
        );
        assert_eq!(
            resolve_builtin_default_enabled("writing-skills", "SwarmWorker"),
            Some(false)
        );
        assert_eq!(
            resolve_builtin_default_enabled("ppt-design", "Standard"),
            None
        );
        assert_eq!(
            resolve_builtin_default_enabled("agent-browser", "Standard"),
            None
        );
    }
}

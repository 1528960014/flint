//! Compatibility re-export for skill catalog facts.
//!
//! The provider-neutral owner lives in `openbitfun-agent-runtime`.

pub use crate::service::skills::contracts::builtin_skill_group_key;

#[cfg(test)]
mod tests {
    use super::builtin_skill_group_key;
    use crate::service::skills::builtin::builtin_skill_dir_names;

    #[test]
    fn builtin_skill_groups_match_expected_sets() {
        for removed in [
            "docx",
            "pdf",
            "pptx",
            "xlsx",
            "agent-browser",
            "create-agent",
            "debug",
            "find-skills",
            "generate-image",
            "miniapp-dev",
            "multitask",
            "openbitfun-frontend-dev",
            "openbitfun-skin-designer",
            "plan",
            "ppt-design",
            "visualize",
        ] {
            assert_eq!(builtin_skill_group_key(removed), None);
        }
        assert_eq!(
            builtin_skill_group_key("commit-push-pr"),
            Some("coordination")
        );
        assert_eq!(
            builtin_skill_group_key("fingerprint-browser"),
            Some("coordination")
        );
        assert_eq!(builtin_skill_group_key("plan-work"), Some("planning"));
        assert_eq!(builtin_skill_group_key("spark-dev"), Some("creation"));
        assert_eq!(
            builtin_skill_group_key("systematic-debugging"),
            Some("debugging")
        );
        assert_eq!(
            builtin_skill_group_key("test-and-review"),
            Some("coordination")
        );
        assert_eq!(
            builtin_skill_group_key("verify-before-completion"),
            Some("coordination")
        );
        assert_eq!(builtin_skill_group_key("writing-skills"), Some("creation"));
        assert_eq!(builtin_skill_group_key("unknown-skill"), None);
    }

    #[test]
    fn runtime_catalog_covers_all_embedded_builtin_skills() {
        let dir_names = builtin_skill_dir_names();
        assert_eq!(dir_names.len(), 8);
        for dir_name in dir_names {
            assert!(
                builtin_skill_group_key(dir_name).is_some(),
                "Missing built-in skill catalog entry for '{}'",
                dir_name
            );
        }
    }
}

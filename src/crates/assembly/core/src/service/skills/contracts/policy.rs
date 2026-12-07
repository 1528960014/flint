use super::catalog::{builtin_skill_spec, BuiltinSkillGroup, BuiltinSkillSpec};
use openbitfun_core_types::agent_identity::canonical_agent_config_id;
use std::borrow::Cow;

const STANDARD_HARNESS_CONFIG_ID: &str = "Standard";
#[cfg(test)]
const STANDARD_HARNESS_CONFIG_MEMBERS: &[&str] = &["Standard"];

fn resolve_mode_config_profile_id<'a>(mode_id: &'a str) -> Cow<'a, str> {
    Cow::Borrowed(canonical_agent_config_id(mode_id))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SkillModeId {
    CodingShared,
    DeepResearch,
    SwarmWorker,
    Other,
}

impl SkillModeId {
    fn parse(mode_id: &str) -> Self {
        match mode_id.trim() {
            STANDARD_HARNESS_CONFIG_ID => Self::CodingShared,
            "DeepResearch" => Self::DeepResearch,
            "SwarmWorker" => Self::SwarmWorker,
            _ => Self::Other,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PolicyEffect {
    Enable,
    Disable,
}

impl PolicyEffect {
    fn is_enabled(self) -> bool {
        matches!(self, Self::Enable)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SkillSelector {
    Group(BuiltinSkillGroup),
    #[allow(dead_code)]
    DirName(&'static str),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SkillPolicyRule {
    selector: SkillSelector,
    effect: PolicyEffect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ModeSkillPolicy {
    builtin_default: PolicyEffect,
    rules: &'static [SkillPolicyRule],
}

const ENABLE_COORDINATION: SkillPolicyRule = SkillPolicyRule {
    selector: SkillSelector::Group(BuiltinSkillGroup::Coordination),
    effect: PolicyEffect::Enable,
};

const ENABLE_PLANNING: SkillPolicyRule = SkillPolicyRule {
    selector: SkillSelector::Group(BuiltinSkillGroup::Planning),
    effect: PolicyEffect::Enable,
};

const ENABLE_DEBUGGING: SkillPolicyRule = SkillPolicyRule {
    selector: SkillSelector::Group(BuiltinSkillGroup::Debugging),
    effect: PolicyEffect::Enable,
};

const AGENTIC_POLICY: ModeSkillPolicy = ModeSkillPolicy {
    builtin_default: PolicyEffect::Enable,
    rules: &[],
};

const DEEP_RESEARCH_POLICY: ModeSkillPolicy = ModeSkillPolicy {
    builtin_default: PolicyEffect::Disable,
    rules: &[ENABLE_COORDINATION, ENABLE_PLANNING],
};

const SWARM_WORKER_POLICY: ModeSkillPolicy = ModeSkillPolicy {
    builtin_default: PolicyEffect::Disable,
    rules: &[ENABLE_DEBUGGING, ENABLE_COORDINATION],
};

const OTHER_MODE_POLICY: ModeSkillPolicy = ModeSkillPolicy {
    builtin_default: PolicyEffect::Disable,
    rules: &[ENABLE_COORDINATION],
};

fn policy_for_mode(mode_id: &str) -> ModeSkillPolicy {
    let policy_scope = resolve_mode_config_profile_id(mode_id);
    match SkillModeId::parse(policy_scope.as_ref()) {
        SkillModeId::CodingShared => AGENTIC_POLICY,
        SkillModeId::DeepResearch => DEEP_RESEARCH_POLICY,
        SkillModeId::SwarmWorker => SWARM_WORKER_POLICY,
        SkillModeId::Other => OTHER_MODE_POLICY,
    }
}

fn selector_matches(selector: SkillSelector, spec: &BuiltinSkillSpec) -> bool {
    match selector {
        SkillSelector::Group(group) => spec.group == group,
        SkillSelector::DirName(dir_name) => spec.dir_name == dir_name,
    }
}

fn resolve_builtin_default_effect(spec: &BuiltinSkillSpec, mode_id: &str) -> PolicyEffect {
    let policy = policy_for_mode(mode_id);
    let mut current = policy.builtin_default;

    for rule in policy.rules {
        if selector_matches(rule.selector, spec) {
            current = rule.effect;
        }
    }

    current
}

pub fn resolve_builtin_default_enabled(dir_name: &str, mode_id: &str) -> Option<bool> {
    builtin_skill_spec(dir_name)
        .map(|spec| resolve_builtin_default_effect(spec, mode_id).is_enabled())
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::catalog::BUILTIN_SKILL_SPECS;
    use super::{STANDARD_HARNESS_CONFIG_ID, STANDARD_HARNESS_CONFIG_MEMBERS};

    #[test]
    fn all_seven_zero_baggage_skills_default_enabled_in_standard_coding_modes() {
        assert_eq!(BUILTIN_SKILL_SPECS.len(), 7);
        for spec in BUILTIN_SKILL_SPECS {
            assert_eq!(
                resolve_builtin_default_enabled(spec.dir_name, STANDARD_HARNESS_CONFIG_ID),
                Some(true),
                "built-in skill {} should default enabled in standard coding mode",
                spec.dir_name
            );
        }
    }

    #[test]
    fn shared_coding_modes_use_their_profile_builtin_skill_defaults() {
        for spec in BUILTIN_SKILL_SPECS {
            let expected =
                resolve_builtin_default_enabled(spec.dir_name, STANDARD_HARNESS_CONFIG_ID);
            for mode_id in STANDARD_HARNESS_CONFIG_MEMBERS {
                assert_eq!(
                    resolve_builtin_default_enabled(spec.dir_name, mode_id),
                    expected,
                    "builtin skill {} differs for shared coding mode {}",
                    spec.dir_name,
                    mode_id
                );
            }
        }
    }

    #[test]
    fn specialist_modes_scope_builtin_skills() {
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
    }
}

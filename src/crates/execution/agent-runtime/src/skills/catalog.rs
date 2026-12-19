#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum BuiltinSkillGroup {
    Creation,
    Debugging,
    Coordination,
    Planning,
}

impl BuiltinSkillGroup {
    fn as_str(self) -> &'static str {
        match self {
            Self::Creation => "creation",
            Self::Debugging => "debugging",
            Self::Coordination => "coordination",
            Self::Planning => "planning",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct BuiltinSkillSpec {
    pub(super) dir_name: &'static str,
    pub(super) group: BuiltinSkillGroup,
}

pub(super) const BUILTIN_SKILL_SPECS: &[BuiltinSkillSpec] = &[
    BuiltinSkillSpec {
        dir_name: "commit-push-pr",
        group: BuiltinSkillGroup::Coordination,
    },
    BuiltinSkillSpec {
        dir_name: "fingerprint-browser",
        group: BuiltinSkillGroup::Coordination,
    },
    BuiltinSkillSpec {
        dir_name: "plan-work",
        group: BuiltinSkillGroup::Planning,
    },
    BuiltinSkillSpec {
        dir_name: "spark-dev",
        group: BuiltinSkillGroup::Creation,
    },
    BuiltinSkillSpec {
        dir_name: "systematic-debugging",
        group: BuiltinSkillGroup::Debugging,
    },
    BuiltinSkillSpec {
        dir_name: "test-and-review",
        group: BuiltinSkillGroup::Coordination,
    },
    BuiltinSkillSpec {
        dir_name: "verify-before-completion",
        group: BuiltinSkillGroup::Coordination,
    },
    BuiltinSkillSpec {
        dir_name: "writing-skills",
        group: BuiltinSkillGroup::Creation,
    },
];

pub(super) fn builtin_skill_spec(dir_name: &str) -> Option<&'static BuiltinSkillSpec> {
    BUILTIN_SKILL_SPECS
        .iter()
        .find(|spec| spec.dir_name == dir_name)
}

fn builtin_skill_group(dir_name: &str) -> Option<BuiltinSkillGroup> {
    builtin_skill_spec(dir_name).map(|spec| spec.group)
}

pub fn builtin_skill_group_key(dir_name: &str) -> Option<&'static str> {
    builtin_skill_group(dir_name).map(BuiltinSkillGroup::as_str)
}

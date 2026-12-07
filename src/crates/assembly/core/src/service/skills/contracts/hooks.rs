//! Standalone validation for skill frontmatter `hooks:` declarations
//! (lifted out of legacy `openbitfun-agent-runtime::skills::hooks` without
//! depending on `native_hooks`).

use super::SkillParseError;
use serde_json::Value;

const KNOWN_HOOK_EVENTS: &[&str] = &[
    "PreToolUse",
    "PermissionRequest",
    "PostToolUse",
    "PreCompact",
    "PostCompact",
    "SessionStart",
    "SessionEnd",
    "UserPromptSubmit",
    "SubagentStart",
    "SubagentStop",
    "Stop",
];

#[derive(Debug, Clone)]
pub struct SkillHooks {
    handler_count: usize,
    fingerprint: String,
}

impl SkillHooks {
    pub fn from_yaml(value: &serde_yaml::Value) -> Result<Self, SkillParseError> {
        let value = serde_json::to_value(value).map_err(|error| {
            SkillParseError::InvalidFormat(format!("Invalid skill hooks: {error}"))
        })?;
        let invalid = || {
            SkillParseError::InvalidFormat(
                "Skill hooks must contain valid event matcher groups and command handlers".into(),
            )
        };
        let events = value.as_object().ok_or_else(invalid)?;
        let mut handler_count = 0usize;
        for (event, groups) in events {
            if !KNOWN_HOOK_EVENTS.contains(&event.as_str()) {
                return Err(SkillParseError::UnsupportedClaudeField(format!(
                    "hooks.{event}"
                )));
            }
            for group in groups.as_array().ok_or_else(invalid)? {
                let group = group.as_object().ok_or_else(invalid)?;
                if let Some(field) = group
                    .keys()
                    .find(|field| !matches!(field.as_str(), "matcher" | "hooks"))
                {
                    return Err(SkillParseError::UnsupportedClaudeField(format!(
                        "hooks.{field}"
                    )));
                }
                if let Some(matcher) = group.get("matcher") {
                    if !matcher.is_string() {
                        return Err(invalid());
                    }
                }
                for handler in group
                    .get("hooks")
                    .and_then(Value::as_array)
                    .ok_or_else(invalid)?
                {
                    let handler = handler.as_object().ok_or_else(invalid)?;
                    if let Some(kind) = handler.get("type").and_then(Value::as_str) {
                        if kind != "command" {
                            return Err(SkillParseError::UnsupportedClaudeField(format!(
                                "hooks.type={kind}"
                            )));
                        }
                    }
                    if let Some(field) = handler.keys().find(|field| {
                        !matches!(
                            field.as_str(),
                            "type"
                                | "command"
                                | "commandWindows"
                                | "timeout"
                                | "statusMessage"
                                | "once"
                        )
                    }) {
                        return Err(SkillParseError::UnsupportedClaudeField(format!(
                            "hooks.{field}"
                        )));
                    }
                    if handler.get("once").is_some_and(|once| !once.is_boolean()) {
                        return Err(invalid());
                    }
                    let has_command = handler
                        .get("command")
                        .and_then(Value::as_str)
                        .is_some_and(|cmd| !cmd.trim().is_empty())
                        || handler
                            .get("commandWindows")
                            .and_then(Value::as_str)
                            .is_some_and(|cmd| !cmd.trim().is_empty());
                    if !has_command {
                        return Err(invalid());
                    }
                    handler_count += 1;
                }
            }
        }
        Ok(Self {
            handler_count,
            fingerprint: value.to_string(),
        })
    }

    pub fn is_empty(&self) -> bool {
        self.handler_count == 0
    }

    pub fn fingerprint(&self) -> &str {
        &self.fingerprint
    }
}

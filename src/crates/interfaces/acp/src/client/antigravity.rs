use std::collections::BTreeSet;
use std::path::Path;
use std::time::Duration;

use agent_client_protocol::schema::{
    ClientCapabilities, ElicitationCapabilities, ElicitationFormCapabilities, InitializeResponse,
    Meta, PermissionOption, RequestPermissionRequest,
};
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::config::AcpClientConfig;

#[path = "antigravity/question.rs"]
pub(super) mod question;

pub(super) const ID: &str = "antigravity";
pub(super) const API_KEY: &str = "GEMINI_API_KEY";
const SERVER_NAME: &str = "Antigravity ACP Server";
const MINIMUM: Version = Version::new(1, 5, 5);
const API_KEY_ALIAS: &str = "GOOGLE_API_KEY";
const SKILL_ROOTS: [&str; 3] = [".gemini/skills", ".agents/skills", "antigravity-cli/skills"];

pub(super) async fn discover_local_skills(cwd: &Path, gemini_dir: Option<&str>) -> Vec<String> {
    let home = gemini_dir
        .map(std::path::PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".gemini")));
    let roots = [
        Some(cwd.join(SKILL_ROOTS[0])),
        Some(cwd.join(SKILL_ROOTS[1])),
        home.map(|home| cwd.join(home).join(SKILL_ROOTS[2])),
    ];
    let mut skills = BTreeSet::new();
    for root in roots.into_iter().flatten() {
        let Ok(mut entries) = tokio::fs::read_dir(root).await else {
            continue;
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            if tokio::fs::metadata(entry.path().join("SKILL.md"))
                .await
                .is_ok_and(|file| file.is_file())
            {
                if let Ok(name) = entry.file_name().into_string() {
                    skills.insert(name);
                }
            }
        }
    }
    skills.into_iter().collect()
}

pub(super) fn remote_skills_command(cwd: &str, gemini_dir: Option<&str>) -> String {
    use super::remote_shell::{remote_user_shell_command, shell_escape};

    let global = gemini_dir
        .map(|dir| shell_escape(&format!("{dir}/{}", SKILL_ROOTS[2])))
        .unwrap_or_else(|| format!("\"${{HOME:?}}/.gemini/{}\"", SKILL_ROOTS[2]));
    remote_user_shell_command(&format!(
        "cd {} && for root in {} {} {global}; do for skill in \"$root\"/*/SKILL.md; do [ -f \"$skill\" ] || continue; dir=${{skill%/*}}; printf '%s\\0' \"${{dir##*/}}\"; done; done",
        shell_escape(cwd), SKILL_ROOTS[0], SKILL_ROOTS[1],
    ))
}

pub(super) fn parse_remote_skills(output: &str) -> Vec<String> {
    output
        .split_terminator('\0')
        .filter(|name| !name.is_empty())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .map(str::to_owned)
        .collect()
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityCapabilities {
    pub prompt_steering: bool,
    pub full_model_list: bool,
}

pub(super) fn is_client(id: &str, command: Option<&str>) -> bool {
    id == ID
        || command.is_some_and(|command| {
            matches!(command.rsplit(['/', '\\']).next(), Some("agy" | "agy.exe"))
        })
}

pub(super) fn version_capabilities(version: &str) -> Result<AntigravityCapabilities, String> {
    let version_text = version.trim();
    let version_text = version_text
        .strip_prefix("agy_acp_server_")
        .or_else(|| version_text.strip_prefix('v'))
        .unwrap_or(version_text);
    let version = Version::parse(version_text).map_err(|_| {
        format!("Antigravity reported an invalid version ({version_text:?}). Install agy {MINIMUM} or newer and verify `agy --version`.")
    })?;
    if version.cmp_precedence(&MINIMUM).is_lt() {
        return Err(format!(
            "Antigravity {version} is too old. Upgrade agy to {MINIMUM} or newer for isolated credentials."
        ));
    }
    Ok(AntigravityCapabilities {
        prompt_steering: version.cmp_precedence(&Version::new(1, 5, 0)).is_ge(),
        full_model_list: version.cmp_precedence(&Version::new(1, 5, 1)).is_ge(),
    })
}

pub(super) fn handshake(response: &InitializeResponse) -> Result<AntigravityCapabilities, String> {
    let Some(info) = response
        .agent_info
        .as_ref()
        .filter(|info| info.name == SERVER_NAME)
    else {
        return Err(format!("Expected {SERVER_NAME} from `agy acp`. Verify the configured executable is Google Antigravity CLI {MINIMUM} or newer."));
    };
    if response.protocol_version != agent_client_protocol::schema::ProtocolVersion::V1 {
        return Err("Antigravity did not negotiate ACP protocol version 1.".to_string());
    }
    version_capabilities(&info.version)
}

pub(super) fn timeout(windows: bool, other: Duration) -> Duration {
    if windows {
        other.max(Duration::from_secs(15))
    } else {
        other
    }
}

pub(super) fn client_capabilities() -> ClientCapabilities {
    ClientCapabilities::new()
        .elicitation(ElicitationCapabilities::new().form(ElicitationFormCapabilities::new()))
}

pub(super) fn isolate_environment(
    command: &mut tokio::process::Command,
    env: Option<&std::collections::HashMap<String, String>>,
) {
    command.env_remove(API_KEY).env_remove(API_KEY_ALIAS);
    for key in env
        .into_iter()
        .flat_map(|env| env.keys())
        .filter(|key| is_api_key(key))
    {
        command.env_remove(key);
    }
}

fn is_api_key(key: &str) -> bool {
    key.eq_ignore_ascii_case(API_KEY) || key.eq_ignore_ascii_case(API_KEY_ALIAS)
}

pub(super) fn remote_assignments(
    env: Option<&std::collections::HashMap<String, String>>,
) -> String {
    let mut assignments = String::new();
    if let Some(env) = env {
        for assignment in super::remote_shell::render_remote_env_assignments(env) {
            if assignment
                .split_once('=')
                .is_none_or(|(key, _)| !is_api_key(key))
            {
                assignments.push_str(&assignment);
                assignments.push(' ');
            }
        }
    }
    assignments
}

pub(super) fn remote_environment(
    env: Option<&std::collections::HashMap<String, String>>,
) -> String {
    format!(
        "env -u {API_KEY} -u {API_KEY_ALIAS} {}",
        remote_assignments(env)
    )
}

pub(super) fn launch_args(config: &AcpClientConfig) -> Result<impl Iterator<Item = &str>, String> {
    // agy's native bypass can swallow a callback before the host sees it.
    // Implement auto-approval in the ACP client, after classifying the request.
    for arg in &config.args {
        match arg.split('=').next().unwrap_or_default() {
            "--dangerously-skip-permissions" | "-dangerously-skip-permissions" => {
                return Err("Remove --dangerously-skip-permissions from Antigravity args and use permissionMode: allow_once instead, so questions still reach the user.".into());
            }
            "--gemini-dir" | "--gemini_dir" | "-gemini-dir" | "-gemini_dir" => {
                return Err("Set Antigravity's geminiDir in the ACP client config instead of passing --gemini-dir in args.".into());
            }
            _ => {}
        }
    }
    let home_args = match config.gemini_dir.as_deref() {
        Some(path) if path.trim().is_empty() => {
            return Err("Antigravity geminiDir cannot be empty.".into())
        }
        Some(path) => Some(["--gemini-dir", path]),
        None => None,
    };
    Ok(config
        .args
        .iter()
        .map(String::as_str)
        .chain(home_args.into_iter().flatten()))
}

pub(super) fn skill_roots() -> [&'static str; 3] {
    SKILL_ROOTS
}

pub(super) fn permission_request(
    request: &RequestPermissionRequest,
) -> Option<Result<question::Question, agent_client_protocol::Error>> {
    is_interaction(request).then(|| question::Question::interaction(request))
}

pub(super) fn is_interaction(request: &RequestPermissionRequest) -> bool {
    let call = &request.tool_call;
    let interaction = |name: &str| {
        let name = name.trim_start();
        let name = name
            .strip_prefix("Run ")
            .or_else(|| name.strip_prefix("Running "))
            .unwrap_or(name);
        name.starts_with("interaction_") || matches!(name, "elicitation" | "elicitation/create")
    };
    interaction(&call.tool_call_id.0)
        || call.fields.title.as_deref().is_some_and(interaction)
        || [request.meta.as_ref(), call.meta.as_ref()]
            .into_iter()
            .flatten()
            .any(|meta| meta.contains_key("elicitation"))
        || call.fields.raw_input.as_ref().is_some_and(|input| {
            input.get("elicitation").is_some()
                || [
                    "tool",
                    "toolName",
                    "tool_name",
                    "ToolName",
                    "name",
                    "requestName",
                ]
                .iter()
                .any(|key| {
                    input
                        .get(key)
                        .and_then(Value::as_str)
                        .is_some_and(interaction)
                })
        })
}

pub(super) fn warning(meta: Option<&Meta>) -> Option<String> {
    let warning = meta?.get("agy.security.warning")?;
    let text = warning
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .or_else(|| {
            ["message", "title"].iter().find_map(|key| {
                warning
                    .get(key)?
                    .as_str()
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
            })
        })?;
    Some(text.chars().take(512).collect())
}

pub(super) fn permission_option(option: &PermissionOption) -> Value {
    let mut value = serde_json::to_value(option).expect("ACP permission option is serializable");
    if let Some(warning) = warning(option.meta.as_ref()) {
        // Existing permission cards display the option name in their tooltip.
        value["name"] = format!("{} — {warning}", option.name).into();
        value["warning"] = warning.into();
    }
    value
}

pub(super) fn normalize_tool_input(input: &mut Value) {
    let Some(fields) = input.as_object_mut() else {
        return;
    };
    for (target, aliases) in [
        ("cmd", &["CommandLine", "command_line", "commandLine"][..]),
        (
            "cwd",
            &["Cwd", "WorkingDirectory", "working_dir", "workingDir"],
        ),
        (
            "file_path",
            &[
                "TargetFile",
                "FilePath",
                "AbsolutePath",
                "Path",
                "target_file",
                "filePath",
                "absolute_path",
                "path",
            ],
        ),
        (
            "start_line",
            &[
                "StartLine",
                "StartLineNumber",
                "startLine",
                "start_line_number",
            ],
        ),
        (
            "end_line",
            &["EndLine", "EndLineNumber", "endLine", "end_line_number"],
        ),
        (
            "old_string",
            &["OldString", "TargetContent", "target_content", "Target", "target"],
        ),
        (
            "new_string",
            &[
                "NewString",
                "ReplacementContent",
                "replacement_content",
                "Replacement",
                "replacement",
            ],
        ),
        (
            "content",
            &["Content", "CodeContent", "FileContent", "file_content"],
        ),
    ] {
        move_alias(fields, target, aliases);
    }
    if let Some(Value::String(path)) = fields.get_mut("file_path") {
        let normalized = super::tool_card_bridge::normalize_windows_leading_slash_path(path);
        if normalized != *path {
            *path = normalized;
        }
    }
    if !fields.contains_key("offset") {
        if let Some(start) = fields.get("start_line").and_then(Value::as_u64) {
            fields.insert("offset".into(), start.into());
        }
    }
    if !fields.contains_key("limit") {
        if let Some(count) = fields
            .get("end_line")
            .and_then(Value::as_u64)
            .zip(fields.get("start_line").and_then(Value::as_u64))
            .and_then(|(end, start)| end.checked_sub(start)?.checked_add(1))
        {
            fields.insert("limit".into(), count.into());
        }
    }
}

pub(super) fn normalize_tool_output(output: &mut Value) {
    let Some(fields) = output.as_object_mut() else {
        return;
    };
    move_alias(
        fields,
        "output",
        &["combinedOutput", "combined_output", "CombinedOutput"],
    );
    move_alias(fields, "exit_code", &["exitCode", "ExitCode"]);
}

fn move_alias(fields: &mut Map<String, Value>, target: &str, aliases: &[&str]) {
    if !fields.contains_key(target) {
        if let Some(value) = aliases.iter().find_map(|alias| fields.remove(*alias)) {
            fields.insert(target.into(), value);
        }
    }
}

#[cfg(test)]
#[path = "antigravity_tests.rs"]
mod tests;

use super::*;
use agent_client_protocol::schema::{Implementation, ProtocolVersion};
use serde_json::json;

#[test]
fn accepts_only_supported_native_acp_handshakes() {
    let response = |name, version| {
        InitializeResponse::new(ProtocolVersion::V1).agent_info(Implementation::new(name, version))
    };
    for version in ["1.4.12", "1.5.4", "1.5.5-rc.2", "1.5", "1.5.5oops"] {
        assert!(
            handshake(&response(SERVER_NAME, version))
                .unwrap_err()
                .contains("1.5.5"),
            "{version}"
        );
    }
    for version in ["1.5.5", "v1.5.5+windows", "agy_acp_server_1.5.17", "2.0.0"] {
        let capabilities = handshake(&response(SERVER_NAME, version)).unwrap();
        assert!(capabilities.prompt_steering && capabilities.full_model_list);
    }
    assert!(handshake(&response("Codex", "2.0.0")).is_err());
    assert!(handshake(&InitializeResponse::new(ProtocolVersion::V1)).is_err());
}

#[test]
fn windows_gets_at_least_fifteen_seconds_without_truncating_longer_deadlines() {
    assert_eq!(
        timeout(true, Duration::from_secs(3)),
        Duration::from_secs(15)
    );
    assert_eq!(
        timeout(true, Duration::from_secs(60)),
        Duration::from_secs(60)
    );
    assert_eq!(
        timeout(false, Duration::from_secs(3)),
        Duration::from_secs(3)
    );
}

#[test]
fn classifies_questions_before_the_permission_approval_path() {
    for (tool_call_id, title, raw_input, meta) in [
        (
            "interaction_17",
            "Choose a destination",
            json!({}),
            json!({}),
        ),
        ("tool-1", "Run interaction_pick", json!({}), json!({})),
        (
            "tool-2",
            "Choose a destination",
            json!({"ToolName":"interaction_pick"}),
            json!({}),
        ),
        (
            "tool-3",
            "Choose a destination",
            json!({}),
            json!({"elicitation":{"mode":"form"}}),
        ),
        ("tool-4", "elicitation/create", json!({}), json!({})),
    ] {
        let request = serde_json::from_value(json!({
            "sessionId":"session", "toolCall":{"toolCallId":tool_call_id, "title":title, "rawInput":raw_input},
            "options":[{"optionId":"a", "name":"Pick this", "kind":"allow_once"}], "_meta":meta
        })).unwrap();
        assert!(matches!(permission_request(&request), Some(Ok(_))));
    }
    let regular = serde_json::from_value(json!({
        "sessionId":"session", "toolCall":{"toolCallId":"exec-1", "title":"Run command"}, "options":[]
    })).unwrap();
    assert!(permission_request(&regular).is_none());
}

#[test]
fn warns_about_the_exact_permission_option_without_losing_metadata() {
    let option = serde_json::from_value(json!({
        "optionId":"forever", "name":"Always allow", "kind":"allow_always",
        "_meta":{"agy.security.warning":{"title":"Risk", "message":"  Future shell commands skip review.  "}}
    })).unwrap();
    let normalized = permission_option(&option);
    assert_eq!(normalized["optionId"], "forever");
    assert_eq!(normalized["warning"], "Future shell commands skip review.");
    assert_eq!(normalized["_meta"]["agy.security.warning"]["title"], "Risk");
    assert!(normalized["name"]
        .as_str()
        .unwrap()
        .contains("Future shell commands"));
}

#[test]
fn normalizes_terminal_and_file_fields_without_touching_unrelated_payloads() {
    for mut params in [
        json!({"CommandLine":"echo hello", "WorkingDirectory":"/repo"}),
        json!({"command_line":"echo hello", "working_dir":"/repo"}),
    ] {
        normalize_tool_input(&mut params);
        assert_eq!(params, json!({"cmd":"echo hello", "cwd":"/repo"}));
    }
    let mut result = json!({"combinedOutput":"hello", "exitCode":7});
    normalize_tool_output(&mut result);
    assert_eq!(result, json!({"output":"hello", "exit_code":7}));
    let mut params = json!({"TargetFile":"/repo/main.rs", "StartLine":23, "EndLine":25, "ReplacementContent":"text", "extra":[1]});
    normalize_tool_input(&mut params);
    assert_eq!(
        params,
        json!({"file_path":"/repo/main.rs", "start_line":23, "end_line":25, "offset":23, "limit":3, "new_string":"text", "extra":[1]})
    );
    let mut params = json!({"file_path":"chosen.rs", "TargetFile":"fallback.rs", "StartLine":25, "EndLine":23, "offset":15});
    normalize_tool_input(&mut params);
    assert_eq!(params["file_path"], "chosen.rs");
    assert_eq!(params["offset"], 15);
    assert!(params.get("limit").is_none());

    let mut edit_params = json!({"Path":"/C:/repo/src/lib.rs", "Target":"old()", "Replacement":"new()"});
    normalize_tool_input(&mut edit_params);
    assert_eq!(
        edit_params,
        json!({"file_path":"C:/repo/src/lib.rs", "old_string":"old()", "new_string":"new()"})
    );

    let mut write_params = json!({"Path":"/C:/repo/README.md", "Content":"hello\n", "Overwrite":true});
    normalize_tool_input(&mut write_params);
    assert_eq!(
        write_params,
        json!({"file_path":"C:/repo/README.md", "content":"hello\n", "Overwrite":true})
    );
}

#[test]
fn preserves_default_auth_and_applies_isolated_launch_overrides() {
    let old = json!({"command":"agy", "args":["acp"]});
    let default: AcpClientConfig = serde_json::from_value(old).unwrap();
    assert_eq!(launch_args(&default).unwrap().collect::<Vec<_>>(), ["acp"]);
    assert!(serde_json::to_value(default)
        .unwrap()
        .get("geminiDir")
        .is_none());
    let mut config: AcpClientConfig = serde_json::from_value(json!({
        "command":"agy", "args":["acp"], "gemini_dir":"/accounts/Work profile",
        "env":{"GEMINI_API_KEY":"not-this-account", "Google_Api_Key":"also-not", "KEEP":"value"}
    }))
    .unwrap();
    assert_eq!(
        launch_args(&config).unwrap().collect::<Vec<_>>(),
        ["acp", "--gemini-dir", "/accounts/Work profile"]
    );
    let mut command = openbitfun_core::util::process_manager::create_tokio_command("agy");
    super::super::requirements::apply_command_environment(&mut command, Some(&config.env));
    isolate_environment(&mut command, Some(&config.env));
    let env = command
        .as_std()
        .get_envs()
        .map(|(key, value)| (key.to_string_lossy(), value))
        .collect::<Vec<_>>();
    assert!(env
        .iter()
        .any(|(key, value)| key == API_KEY && value.is_none()));
    assert!(!env
        .iter()
        .any(|(key, value)| is_api_key(key) && value.is_some()));
    assert!(env
        .iter()
        .any(|(key, value)| key == "KEEP" && value.is_some_and(|value| value == "value")));
    assert_eq!(
        remote_environment(Some(&config.env)),
        "env -u GEMINI_API_KEY -u GOOGLE_API_KEY KEEP=value "
    );
    for bypass in [
        "--dangerously-skip-permissions",
        "--dangerously-skip-permissions=true",
        "--gemini-dir=other",
    ] {
        config.args.push(bypass.into());
        assert!(launch_args(&config).is_err());
        config.args.pop();
    }
}

#[tokio::test]
async fn lists_workspace_and_profile_skills_without_using_other_profiles() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().join("workspace");
    let profile = root.path().join("account two");
    for (dir, skill) in [
        (cwd.join(".gemini/skills"), "legacy"),
        (cwd.join(".agents/skills"), "new"),
        (profile.join("antigravity-cli/skills"), "global"),
        (profile.join("antigravity-cli/skills"), "new"),
        (
            root.path().join("account one/antigravity-cli/skills"),
            "different-account",
        ),
    ] {
        let folder = dir.join(skill);
        tokio::fs::create_dir_all(&folder).await.unwrap();
        tokio::fs::write(folder.join("SKILL.md"), "# Example skill")
            .await
            .unwrap();
    }
    tokio::fs::create_dir(cwd.join(".agents/skills/no-skill-file"))
        .await
        .unwrap();
    assert_eq!(
        discover_local_skills(&cwd, profile.to_str()).await,
        ["global", "legacy", "new"]
    );
    assert_eq!(
        parse_remote_skills("new\0legacy\0new\0global\0"),
        ["global", "legacy", "new"]
    );
}

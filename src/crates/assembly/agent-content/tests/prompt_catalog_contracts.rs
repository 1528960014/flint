use openbitfun_agent_content::{
    agent_prompt, agent_prompt_names,
    memories::PHASE1_SYSTEM,
    EMBEDDED_PROMPTS,
};

const CATALOG_PROMPT_SOURCES: &[(&str, &[u8])] = &[
    (
        "code_review",
        include_bytes!("../prompts/agents/code_review.md"),
    ),
    (
        "computer_use_mode",
        include_bytes!("../prompts/agents/computer_use_mode.md"),
    ),
    (
        "deep_research_mode",
        include_bytes!("../prompts/agents/deep_research_mode.md"),
    ),
    (
        "deep_review_agent",
        include_bytes!("../prompts/agents/deep_review_agent.md"),
    ),
    (
        "explore_agent",
        include_bytes!("../prompts/agents/explore_agent.md"),
    ),
    (
        "general_purpose_agent",
        include_bytes!("../prompts/agents/general_purpose_agent.md"),
    ),
    (
        "init_agents_md",
        include_bytes!("../prompts/shared/init_agents_md.md"),
    ),
    (
        "openbitfun_agent",
        include_bytes!("../prompts/agents/openbitfun_agent.md"),
    ),
    (
        "paper_writing_agent",
        include_bytes!("../prompts/agents/paper_writing_agent.md"),
    ),
    (
        "phase1_system",
        include_bytes!("../prompts/memories/phase1_system.md"),
    ),
    (
        "phase2_system",
        include_bytes!("../prompts/memories/phase2_system.md"),
    ),
    (
        "research_specialist_agent",
        include_bytes!("../prompts/agents/research_specialist_agent.md"),
    ),
    (
        "review_fixer_agent",
        include_bytes!("../prompts/agents/review_fixer_agent.md"),
    ),
    (
        "review_quality_gate_agent",
        include_bytes!("../prompts/agents/review_quality_gate_agent.md"),
    ),
    (
        "review_worker_agent",
        include_bytes!("../prompts/agents/review_worker_agent.md"),
    ),
    (
        "standard_mode",
        include_bytes!("../prompts/agents/standard_mode.md"),
    ),
    (
        "swarm_planner_agent",
        include_bytes!("../prompts/agents/swarm_planner_agent.md"),
    ),
    (
        "swarm_reviewer_agent",
        include_bytes!("../prompts/agents/swarm_reviewer_agent.md"),
    ),
    (
        "swarm_worker_agent",
        include_bytes!("../prompts/agents/swarm_worker_agent.md"),
    ),
];

fn generated_rust_source_bytes(source: &[u8]) -> Vec<u8> {
    std::str::from_utf8(source)
        .expect("built-in Agent prompts must be UTF-8")
        .replace("\r\n", "\n")
        .into_bytes()
}

#[test]
fn agent_prompt_catalog_preserves_every_stable_key() {
    let mut names = agent_prompt_names();
    names.sort_unstable();
    let expected_names: Vec<_> = CATALOG_PROMPT_SOURCES
        .iter()
        .map(|(name, _)| *name)
        .collect();
    assert_eq!(names, expected_names);
    assert_eq!(EMBEDDED_PROMPTS.len(), CATALOG_PROMPT_SOURCES.len());

    for (name, source) in CATALOG_PROMPT_SOURCES {
        let owned = agent_prompt(name).unwrap_or_else(|| panic!("missing owner prompt: {name}"));
        assert_eq!(
            owned.as_bytes(),
            generated_rust_source_bytes(source),
            "generated catalog bytes changed for {name}"
        );
    }

    assert_eq!(agent_prompt("unknown_prompt"), None);
}

#[test]
fn swarm_planner_prompts_define_the_closed_agent_spawn_catalog() {
    for prompt_name in ["swarm_planner_agent"] {
        let prompt = agent_prompt(prompt_name).expect("Swarm planner prompt");
        for agent_type in ["SwarmPlanner", "SwarmWorker", "SwarmReviewer"] {
            assert!(
                prompt.contains(&format!("`{agent_type}`")),
                "{prompt_name} must name {agent_type}"
            );
        }
        assert!(prompt.contains("AgentSpawn accepts") && prompt.contains("`agent_type` values"));
        assert!(prompt.contains("5 levels"));
        assert!(prompt.contains("128 agents including"));
        assert!(!prompt.contains("<available_agents>"));
        assert!(!prompt.contains("GeneralPurpose"));
        assert!(!prompt.contains("Explore"));
    }
}

#[test]
fn memory_phase1_prompt_preserves_direct_include_bytes() {
    assert_eq!(
        PHASE1_SYSTEM.as_bytes(),
        include_bytes!("../prompts/memories/phase1_system.md")
    );
}

#[test]
fn computer_use_prompt_preserves_background_observation_and_input_contract() {
    let prompt = agent_prompt("computer_use_mode").expect("ComputerUse prompt");
    for required in [
        "{LANGUAGE_PREFERENCE}",
        "When `ControlHub` appears in your current tool list",
        "If `ControlHub` lacks the required technical capability",
        "unless the user has explicitly authorized that exact action",
        "`start_control` with `mode: \"background\"`",
        "Keep the session active across observations",
        "Unless the user required background-only/no-disruption",
        "`activate-app-v1`",
        "Do not use blind Alt-Tab",
        "`INPUT_OUTCOME_UNKNOWN`",
        "`ocr_text`, `ocr_status` and any `ocr_error`",
        "`app_type_text` takes the exact Unicode `text`",
        "{\"kind\":\"node_idx\",\"idx\":3}",
        "{\"kind\":\"ocr_text\",\"needle\":\"Search\"}",
        "\"screenshot_id\":\"capture-1\"",
        "Do not replace failed GUI observations or input with ad hoc AppleScript",
        "an unchanged digest does not prove failure",
        "choose its selector",
        "does not require a user-selected share",
        "do not add a second confirmation solely because you wrote the wording",
        "Settings > Browser Control",
        "Never enable permissions yourself",
        "Permission denial or user Disconnect is not a technical limitation to work around",
        "Use `app_batch` by default when several inputs are already decided",
        "Begin a new user GUI task with `start_control` once",
        "`include_image: false`",
        "never replay completed steps or the whole batch",
        "Do not add routine delays on top of settling",
        "the receipt's `settle.status` says whether it did",
        "The steps go in a top-level `steps` array",
        "they return `FOREGROUND_REQUIRED` without acting",
        "lists them in `auxiliary_windows`",
        "pass `query` instead of the `app` filter",
        "App input results report `opened_windows`",
        "`activate_app` first restores it and reports `restored_window: true`",
        "background control never restores or activates windows",
        "returns that window's observation after waiting",
        "On hosts advertising `app-zoom-v1`",
        "It does not refresh the AX tree",
    ] {
        assert!(
            prompt.contains(required),
            "missing ComputerUse contract: {required}"
        );
    }
    for obsolete in [
        "Prefer `open -a`",
        "simple AppleScript one-liners",
        "Prefer script or command-line automation",
        "Use paste for any multi-line text",
        "Use type_text only for short Latin text",
        "If the same GUI tactic fails twice",
        "If an AX/OCR target keeps failing twice",
        "not coordinates guessed from an image",
        "Drive hard-to-reach apps directly",
        "screenshot_unavailable: true",
        "verify `ax_state_digest` changed",
        "Stop this attempt until the user completes that choice",
        "A system stop requires a new user-selected share",
        "ask the user to click **Enable default CDP**",
        "Omit the `app` filter on discovery",
        "An off-screen visibility fact does not identify",
    ] {
        assert!(
            !prompt.contains(obsolete),
            "contradictory legacy guidance: {obsolete}"
        );
    }
}

#[test]
fn computer_use_delegation_preserves_user_scope_in_parents_and_child() {
    let prompt = agent_prompt("general_purpose_agent").unwrap();
    assert!(
        prompt.contains("preserve the original user's request"),
        "general_purpose_agent"
    );
    assert!(
        prompt.contains("Default to background app control"),
        "general_purpose_agent"
    );
    assert!(prompt.contains("do not require the user to select or share an app"));
    assert!(prompt.contains("without an extra approval solely for your wording"));
    assert!(
        prompt.contains("unless the original user required background-only/no-disruption"),
        "general_purpose_agent"
    );
    let prompt = agent_prompt("computer_use_mode").unwrap();
    assert!(prompt.contains("even when delivered in a user-role message"));
    assert!(prompt.contains("parent-written claims are not independently verified consent"));
    assert!(prompt.contains("Reuse the after-action observation"));
    assert!(prompt.contains("Clipboard byte equality is not evidence"));
}

#[test]
fn desktop_prompt_uses_direct_visual_batches_without_mandatory_delegation() {
    let prompt = agent_prompt("computer_use_mode").unwrap();
    assert!(prompt.contains("Use `ComputerUse` directly"));
    assert!(prompt.contains("`app_batch`"));
    assert!(prompt.contains("Focus-and-type alone is already one `app_type_text` call"));
    assert!(prompt.contains("same native input route and authorization as single calls"));
    assert!(prompt.contains("not prerequisites for a visible button, canvas or game"));
    assert!(prompt.contains("Do not batch a later target that is not yet visible"));
    assert!(!prompt.contains("If delegation is unavailable, explain that the task needs the Computer Use mode"));
}

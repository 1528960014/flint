use super::super::test_support::test_persistent_coordinator;
use crate::agentic::coordination::{DialogScheduler, DialogSubmissionPolicy, DialogTriggerSource};
use crate::agentic::core::{SessionConfig, TurnStats};
use crate::agentic::session::TEST_MODEL_RESOLUTION_AI_CONFIG;
use crate::flint_checkpoint::{
    AgentSessionComposerUpdate, ListTurnCheckpointsRequest, RewindSessionToTurnRequest,
    RewindSessionToTurnResult, RewindWorkspaceScope, TurnCheckpointBoundary, TurnCheckpointService,
};
use crate::service::config::types::{AIConfig, AIModelConfig};
use std::sync::Arc;
use std::time::Duration;

#[tokio::test]
async fn executed_turn_captures_both_boundaries_and_rewind_discards_the_persisted_suffix() {
    let (coordinator, sessions) = test_persistent_coordinator();
    let workspace = tempfile::tempdir().unwrap();
    let repo = git2::Repository::init(workspace.path()).unwrap();
    let file = workspace.path().join("file.txt");
    std::fs::write(&file, "base").unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(std::path::Path::new("file.txt")).unwrap();
    index.write().unwrap();
    let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let author = git2::Signature::now("Checkpoint Test", "test@example.com").unwrap();
    repo.commit(Some("HEAD"), &author, &author, "Initial commit", &tree, &[])
        .unwrap();
    drop(tree);
    drop(repo);
    crate::service::workspace::legacy_compat::register_local_fixture_blocking(workspace.path());
    let workspace_path = workspace.path().to_string_lossy().into_owned();
    let checkpoints = tempfile::tempdir().unwrap();
    let service = Arc::new(TurnCheckpointService::new(checkpoints.path().to_path_buf()));
    coordinator.set_turn_checkpoint_service(service.clone());
    let coordinator = Arc::new(coordinator);
    let scheduler = DialogScheduler::new(coordinator.clone(), sessions.clone());
    let session = sessions
        .create_session(
            "Checkpoint lifecycle".into(),
            "Standard".into(),
            SessionConfig {
                workspace_path: Some(workspace_path.clone()),
                model_id: Some("checkpoint-test-model".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let session_id = session.session_id;
    let storage_path = sessions
        .require_session_storage_path(&session_id)
        .await
        .unwrap();

    // A completed turn written before checkpoint support stays in history.
    sessions
        .start_dialog_turn(
            &session_id,
            "Standard".into(),
            "keep this".into(),
            Some("legacy".into()),
            None,
            None,
        )
        .await
        .unwrap();
    sessions
        .complete_dialog_turn(
            &session_id,
            "legacy",
            "kept reply".into(),
            &[],
            TurnStats::default(),
            Some("complete".into()),
            Some(true),
        )
        .await
        .unwrap();
    sessions.reset_session_state_if_processing(&session_id, "legacy");

    // Exercise real execution/settlement. The test model is deliberately not
    // registered in the execution provider, so no external call is needed.
    let model = AIModelConfig {
        id: "checkpoint-test-model".into(),
        name: "Checkpoint test model".into(),
        provider: "openai".into(),
        model_name: "checkpoint-test-model".into(),
        enabled: true,
        ..AIModelConfig::default()
    };
    TEST_MODEL_RESOLUTION_AI_CONFIG
        .scope(
            AIConfig {
                models: vec![model],
                ..Default::default()
            },
            coordinator.start_dialog_turn(
                session_id.clone(),
                "try again".into(),
                None,
                Some("captured".into()),
                "Standard".into(),
                Some(workspace_path.clone()),
                None,
                None,
                DialogSubmissionPolicy::for_source(DialogTriggerSource::DesktopUi),
                None,
            ),
        )
        .await
        .unwrap();
    coordinator
        .wait_for_turn_settlement(&session_id, "captured", Duration::from_secs(10))
        .await
        .unwrap();

    let list_request = ListTurnCheckpointsRequest {
        session_id: session_id.clone(),
        workspace_id: session.config.workspace_id.clone(),
        workspace_path: Some(workspace_path.clone()),
    };
    let list = service.list_checkpoints(&list_request).unwrap();
    assert_eq!(
        list.checkpoints
            .iter()
            .map(|record| (record.turn_id.as_str(), record.turn_index, record.boundary))
            .collect::<Vec<_>>(),
        vec![
            ("captured", 1, TurnCheckpointBoundary::BeforeTurn),
            ("captured", 1, TurnCheckpointBoundary::AfterTurn),
        ]
    );
    assert!(list
        .checkpoints
        .iter()
        .all(|record| record.checkpoint_commit.is_some()));

    sessions
        .start_dialog_turn(
            &session_id,
            "Standard".into(),
            "discard this too".into(),
            Some("later".into()),
            None,
            None,
        )
        .await
        .unwrap();
    sessions
        .complete_dialog_turn(
            &session_id,
            "later",
            "discarded reply".into(),
            &[],
            TurnStats::default(),
            Some("complete".into()),
            Some(true),
        )
        .await
        .unwrap();
    sessions.reset_session_state_if_processing(&session_id, "later");

    std::fs::write(&file, "keep the live workspace").unwrap();
    let result = service
        .rewind_session_to_turn(
            &coordinator,
            &scheduler,
            &RewindSessionToTurnRequest {
                session_id: session_id.clone(),
                workspace_id: session.config.workspace_id,
                workspace_path: Some(workspace_path),
                target_turn_id: "captured".into(),
                workspace_scope: RewindWorkspaceScope::Conversation,
                expected_storage_turn_index: Some(1),
                expected_catalog_revision: None,
            },
        )
        .await
        .unwrap();
    let RewindSessionToTurnResult::Completed {
        retired_turn_ids,
        composer,
        ..
    } = result
    else {
        panic!("rewind did not complete: {result:?}");
    };
    assert_eq!(retired_turn_ids, ["captured", "later"]);
    assert_eq!(
        composer,
        AgentSessionComposerUpdate::Replace {
            text: "try again".into()
        }
    );
    let turns = sessions
        .persistence_manager()
        .load_session_turns(&storage_path, &session_id)
        .await
        .unwrap();
    assert_eq!(
        turns
            .iter()
            .map(|turn| turn.turn_id.as_str())
            .collect::<Vec<_>>(),
        ["legacy"]
    );
    assert_eq!(
        sessions.get_session(&session_id).unwrap().dialog_turn_ids,
        ["legacy"]
    );
    assert!(service
        .list_checkpoints(&list_request)
        .unwrap()
        .checkpoints
        .is_empty());
    assert_eq!(
        std::fs::read_to_string(file).unwrap(),
        "keep the live workspace"
    );
}

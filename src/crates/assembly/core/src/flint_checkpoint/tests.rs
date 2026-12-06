use super::*;
use git2::{Repository, Signature};
use std::fs;
use std::path::{Path, PathBuf};
use tempfile::TempDir;

fn init_repo(root: &Path) -> Repository {
    let repo = Repository::init(root).expect("init repository");
    fs::write(root.join("file.txt"), "base\n").unwrap();
    commit_all(&repo, "initial");
    repo
}

fn commit_all(repo: &Repository, message: &str) {
    let tree_oid = {
        let mut index = repo.index().unwrap();
        index
            .add_all(["*"].into_iter(), git2::IndexAddOption::DEFAULT, None)
            .unwrap();
        index.write().unwrap();
        index.write_tree().unwrap()
    };
    let tree = repo.find_tree(tree_oid).unwrap();
    let signature = Signature::now("Flint Test", "test@flint.local").unwrap();
    let parent = repo.head().ok().and_then(|head| head.peel_to_commit().ok());
    let parents: Vec<&git2::Commit<'_>> = parent.iter().collect();
    repo.commit(
        Some("HEAD"),
        &signature,
        &signature,
        message,
        &tree,
        &parents,
    )
    .unwrap();
}

fn create_request(
    session_id: &str,
    workspace: &Path,
    turn_id: &str,
    turn_index: u32,
    boundary: TurnCheckpointBoundary,
) -> CreateCheckpointRequest {
    CreateCheckpointRequest {
        session_id: session_id.to_string(),
        workspace_id: "workspace-1".to_string(),
        workspace_path: workspace.to_path_buf(),
        turn_id: turn_id.to_string(),
        turn_index,
        boundary,
    }
}

fn service_fixture() -> (TempDir, TempDir, TurnCheckpointService, PathBuf) {
    let storage = TempDir::new().unwrap();
    let workspace = TempDir::new().unwrap();
    init_repo(workspace.path());
    let service = TurnCheckpointService::new(storage.path().to_path_buf());
    let workspace_path = workspace.path().to_path_buf();
    (storage, workspace, service, workspace_path)
}

#[test]
fn capture_and_list_checkpoints_exposes_wire_summary() {
    let (_storage, workspace, service, workspace_path) = service_fixture();
    service
        .create_checkpoint(&create_request(
            "session-a",
            &workspace_path,
            "turn-0",
            0,
            TurnCheckpointBoundary::BeforeTurn,
        ))
        .unwrap();
    fs::write(workspace.path().join("file.txt"), "changed\n").unwrap();
    service
        .create_checkpoint(&create_request(
            "session-a",
            &workspace_path,
            "turn-0",
            0,
            TurnCheckpointBoundary::AfterTurn,
        ))
        .unwrap();

    let result = service
        .list_checkpoints(&ListTurnCheckpointsRequest {
            session_id: "session-a".to_string(),
            workspace_id: Some("workspace-1".to_string()),
            workspace_path: None,
        })
        .unwrap();
    assert_eq!(result.checkpoints.len(), 2);
    assert_eq!(result.capabilities.unwrap().conversation_only_rewind, true);
    let before = result
        .checkpoints
        .iter()
        .find(|checkpoint| checkpoint.boundary == TurnCheckpointBoundary::BeforeTurn)
        .unwrap();
    assert_eq!(before.checkpoint_id, "0-before");
    assert_eq!(before.quality, TurnWorkspaceCheckpointQuality::Exact);
    assert!(before.git_head.is_some());
    assert!(before.checkpoint_commit.is_some());
    assert_eq!(before.omitted_paths, None);
}

#[test]
fn rewind_restores_tracked_file_from_checkpoint_tree() {
    let (_storage, workspace, service, workspace_path) = service_fixture();
    service
        .create_checkpoint(&create_request(
            "session-a",
            &workspace_path,
            "turn-0",
            0,
            TurnCheckpointBoundary::BeforeTurn,
        ))
        .unwrap();
    fs::write(workspace.path().join("file.txt"), "changed\n").unwrap();

    let result = service
        .restore_rewind_workspace(&RewindRequest {
            session_id: "session-a".to_string(),
            workspace_id: Some("workspace-1".to_string()),
            workspace_path: Some(workspace_path.display().to_string()),
            target_turn_id: "turn-0".to_string(),
            mode: RewindMode::CodeOnly,
            expected_storage_turn_index: Some(0),
            expected_catalog_revision: None,
        })
        .unwrap();
    let RewindSessionToTurnResult::Completed {
        restored_files,
        undo_snapshot_id,
        ..
    } = result
    else {
        panic!("expected completed rewind");
    };
    assert!(restored_files.contains(&"file.txt".to_string()));
    assert!(undo_snapshot_id.is_some());
    assert_eq!(
        fs::read_to_string(workspace.path().join("file.txt")).unwrap(),
        "base\n"
    );
}

#[test]
fn rewind_removes_untracked_file_and_keeps_safety_copy() {
    let (_storage, workspace, service, workspace_path) = service_fixture();
    service
        .create_checkpoint(&create_request(
            "session-b",
            &workspace_path,
            "turn-0",
            0,
            TurnCheckpointBoundary::BeforeTurn,
        ))
        .unwrap();
    fs::write(workspace.path().join("scratch.txt"), "temporary\n").unwrap();

    let result = service
        .restore_rewind_workspace(&RewindRequest {
            session_id: "session-b".to_string(),
            workspace_id: None,
            workspace_path: Some(workspace_path.display().to_string()),
            target_turn_id: "turn-0".to_string(),
            mode: RewindMode::CodeAndConversation,
            expected_storage_turn_index: None,
            expected_catalog_revision: None,
        })
        .unwrap();
    let undo_id = result.undo_snapshot_id().unwrap().to_string();
    assert!(!workspace.path().join("scratch.txt").exists());
    assert!(result.is_completed());

    let restored = service
        .restore_safety_snapshot("session-b", &undo_id)
        .unwrap();
    assert!(restored.restored_files.contains(&"scratch.txt".to_string()));
    assert_eq!(
        fs::read_to_string(workspace.path().join("scratch.txt")).unwrap(),
        "temporary\n"
    );
}

#[test]
fn conversation_only_rewind_does_not_touch_files() {
    let (_storage, workspace, service, workspace_path) = service_fixture();
    service
        .create_checkpoint(&create_request(
            "session-a",
            &workspace_path,
            "turn-0",
            0,
            TurnCheckpointBoundary::BeforeTurn,
        ))
        .unwrap();
    fs::write(workspace.path().join("scratch.txt"), "keep me\n").unwrap();
    let result = service
        .restore_rewind_workspace(&RewindRequest {
            session_id: "session-a".to_string(),
            workspace_id: None,
            workspace_path: None,
            target_turn_id: "turn-0".to_string(),
            mode: RewindMode::ConversationOnly,
            expected_storage_turn_index: None,
            expected_catalog_revision: None,
        })
        .unwrap();
    let RewindSessionToTurnResult::Completed {
        restored_files,
        undo_snapshot_id,
        workspace_checkpoint_truncated,
        ..
    } = result
    else {
        panic!("expected completed rewind");
    };
    assert!(restored_files.is_empty());
    assert!(undo_snapshot_id.is_none());
    assert!(!workspace_checkpoint_truncated);
    assert!(workspace.path().join("scratch.txt").exists());
}

#[test]
fn truncate_after_turn_removes_boundary_and_later_records() {
    let (_storage, _workspace, service, workspace_path) = service_fixture();
    for turn in 0..3 {
        service
            .create_checkpoint(&create_request(
                "session-a",
                &workspace_path,
                &format!("turn-{turn}"),
                turn,
                TurnCheckpointBoundary::BeforeTurn,
            ))
            .unwrap();
    }
    let removed = service.truncate_after_turn("session-a", 1).unwrap();
    assert_eq!(removed.len(), 2);
    let remaining = service
        .list_checkpoints(&ListTurnCheckpointsRequest {
            session_id: "session-a".to_string(),
            workspace_id: None,
            workspace_path: None,
        })
        .unwrap();
    assert_eq!(remaining.checkpoints.len(), 1);
    assert_eq!(remaining.checkpoints[0].turn_index, 0);
}

#[test]
fn corrupt_index_is_quarantined_and_treated_as_empty() {
    let (storage, _workspace, service, workspace_path) = service_fixture();
    service
        .create_checkpoint(&create_request(
            "session-a",
            &workspace_path,
            "turn-0",
            0,
            TurnCheckpointBoundary::BeforeTurn,
        ))
        .unwrap();
    let index_path = storage
        .path()
        .join("session-a")
        .join("session-workspace-checkpoints.json");
    fs::write(&index_path, "{not json").unwrap();
    let listed = service
        .list_checkpoints(&ListTurnCheckpointsRequest {
            session_id: "session-a".to_string(),
            workspace_id: None,
            workspace_path: None,
        })
        .unwrap();
    assert!(listed.checkpoints.is_empty());
    let quarantined: Vec<_> = fs::read_dir(storage.path().join("session-a"))
        .unwrap()
        .filter_map(Result::ok)
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("session-workspace-checkpoints.corrupt-")
        })
        .collect();
    assert_eq!(quarantined.len(), 1);
}

#[test]
fn rewind_reverts_changes_committed_after_the_checkpoint() {
    let (_storage, workspace, service, workspace_path) = service_fixture();
    service
        .create_checkpoint(&create_request(
            "session-a",
            &workspace_path,
            "turn-0",
            0,
            TurnCheckpointBoundary::BeforeTurn,
        ))
        .unwrap();
    fs::write(workspace.path().join("file.txt"), "committed\n").unwrap();
    let repo = Repository::open(workspace.path()).unwrap();
    commit_all(&repo, "turn committed its edit");
    drop(repo);

    let result = service
        .restore_rewind_workspace(&RewindRequest {
            session_id: "session-a".to_string(),
            workspace_id: None,
            workspace_path: None,
            target_turn_id: "turn-0".to_string(),
            mode: RewindMode::CodeOnly,
            expected_storage_turn_index: None,
            expected_catalog_revision: None,
        })
        .unwrap();
    assert!(result.is_completed());
    assert_eq!(
        fs::read_to_string(workspace.path().join("file.txt")).unwrap(),
        "base\n"
    );
}

#[test]
fn workspace_scope_maps_to_rewind_mode() {
    assert_eq!(
        RewindMode::from(RewindWorkspaceScope::Conversation),
        RewindMode::ConversationOnly
    );
    assert_eq!(
        RewindMode::from(RewindWorkspaceScope::ConversationAndWorkspace),
        RewindMode::CodeAndConversation
    );
}

#[test]
fn checkpoint_capture_stays_bounded_on_large_untracked_directory() {
    let workspace = TempDir::new().unwrap();
    let repo = Repository::init(workspace.path()).unwrap();
    fs::write(workspace.path().join("tracked.txt"), "v1\n").unwrap();
    commit_all(&repo, "initial");
    fs::write(workspace.path().join("tracked.txt"), "v2\n").unwrap();

    let huge_dir = workspace.path().join("outputs").join("cache");
    fs::create_dir_all(&huge_dir).unwrap();
    for idx in 0..25 {
        fs::write(huge_dir.join(format!("blob-{idx}.txt")), "data").unwrap();
    }

    let backend = GitSnapshotEngine::new(GitSnapshotLimits {
        max_files: 10,
        ..GitSnapshotLimits::default()
    });
    let snapshot = backend
        .capture(workspace.path(), "session-bounded", "turn-0-before")
        .unwrap();

    assert_eq!(snapshot.quality, TurnWorkspaceCheckpointQuality::TrackedOnly);
    assert!(
        snapshot.files.iter().any(|f| f.path == "tracked.txt"),
        "tracked modifications must still be captured"
    );
    assert!(
        snapshot
            .omissions
            .iter()
            .any(|o| o.path.trim_end_matches('/') == "outputs" && o.reason == "file_count_exhausted"),
        "oversized untracked dir should be omitted as file_count_exhausted: {:?}",
        snapshot.omissions
    );
}

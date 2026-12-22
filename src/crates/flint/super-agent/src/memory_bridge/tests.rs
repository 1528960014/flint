use super::*;
use crate::types::CooldownSignal;
use flint_memory2::{InMemorySecretStore, MemoryResult};
use rusqlite::{Connection, TransactionBehavior};
use std::sync::Barrier;
use std::time::Duration;
use tokio::sync::Notify;

const ASSISTANT: &str = "assistant";

fn bridge(root: &Path) -> ChiefMemoryBridge {
    ChiefMemoryBridge::new(
        SuperAgentStore::at(root.join("ledger.db")),
        root.join("chief"),
        Arc::new(InMemorySecretStore::new()),
    )
}

fn delegation(status: DelegationStatus) -> DelegationRecord {
    DelegationRecord {
        delegation_id: "delegation".into(),
        mission_id: "mission".into(),
        target_assistant_id: ASSISTANT.into(),
        target_workspace_id: None,
        project_workspace_id: None,
        session_id: None,
        turn_id: None,
        engine: None,
        reused_session: false,
        status,
        title: "release".into(),
        summary: String::new(),
        last_report: Some("delegation report".into()),
        execution: Default::default(),
        progress: None,
        active_jobs: Vec::new(),
        created_at: now_rfc3339(),
        updated_at: now_rfc3339(),
    }
}

#[test]
fn independent_connections_merge_all_live_profile_writers() -> Result<()> {
    const ROUNDS: u64 = 12;
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let reader = bridge(root);
    let original = AssistantProfileCard {
        assistant_id: ASSISTANT.into(),
        total_completed: 7,
        total_failed: 3,
        total_rejected: 1,
        updated_at: now_rfc3339(),
        ..Default::default()
    };
    reader.store.upsert_assistant_profile(&original)?;

    // at(), not clone(): each writer has a different Connection and Mutex.
    let start = Barrier::new(6);
    std::thread::scope(|scope| {
        for lane in 0..6 {
            let start = &start;
            scope.spawn(move || {
                let memory = bridge(root);
                start.wait();
                for n in 1..=ROUNDS {
                    match lane {
                        0 | 1 => {
                            let engine = format!("worker-{lane}");
                            memory
                                .apply_handoff_to_profile(&WorkerHandoff {
                                    lead_assistant_id: ASSISTANT.into(),
                                    engine: engine.clone(),
                                    pitfalls: vec![engine],
                                    outcome: Some(if lane == 0 {
                                        HandoffOutcome::Succeeded
                                    } else {
                                        HandoffOutcome::Rejected
                                    }),
                                    ..Default::default()
                                })
                                .unwrap();
                        }
                        2 => {
                            let status = if n % 2 == 0 {
                                DelegationStatus::Completed
                            } else {
                                DelegationStatus::Failed
                            };
                            memory
                                .apply_delegation_to_profile(
                                    &delegation(status),
                                    None,
                                    Some("model"),
                                )
                                .unwrap();
                        }
                        3 => {
                            memory
                                .update_assistant_profile(UpdateAssistantProfileRequest {
                                    assistant_id: ASSISTANT.into(),
                                    notes: Some(format!("curated {n}")),
                                    specialties: Some(vec!["manual specialty".into()]),
                                    ..Default::default()
                                })
                                .unwrap();
                        }
                        4 => {
                            memory
                                .sync_assistant_workspace_profile(
                                    ASSISTANT,
                                    "Assistant",
                                    Some("lead"),
                                    None,
                                    Some("persona"),
                                    None,
                                )
                                .unwrap();
                        }
                        _ => {
                            memory
                                .distill_session_cooldown(DistillCooldownRequest {
                                    assistant_id: ASSISTANT.into(),
                                    session_id: "session".into(),
                                    watermark_seq: n as i64,
                                    signals: vec![CooldownSignal {
                                        title: "topic".into(),
                                        summary: "report".into(),
                                        tags: vec!["research".into()],
                                        category: DigestCategory::Decision,
                                        supersedes_entry_id: None,
                                    }],
                                })
                                .unwrap();
                        }
                    }
                }
            });
        }
    });

    let card = reader.store.get_assistant_profile(ASSISTANT)?.unwrap();
    assert_eq!(card.total_completed, 7 + ROUNDS + ROUNDS / 2);
    assert_eq!(card.total_failed, 3 + ROUNDS / 2);
    assert_eq!(card.total_rejected, 1 + ROUNDS);
    assert_eq!(card.display_name, "Assistant");
    assert_eq!(card.engine, "lead");
    assert_eq!(card.model_id.as_deref(), Some("model"));
    assert_eq!(card.persona_summary, "persona");
    assert_eq!(card.notes, format!("curated {ROUNDS}"));
    assert_eq!(card.specialties, ["manual specialty"]);
    for engine in ["worker-0", "worker-1"] {
        assert!(card
            .preferred_worker_engines
            .iter()
            .any(|item| item == engine));
        assert!(card.recent_pitfalls.iter().any(|item| item == engine));
    }
    assert!(card
        .recent_pitfalls
        .iter()
        .any(|item| item == "delegation report"));
    for focus in ["release", "research"] {
        assert!(card.active_focus.iter().any(|item| item == focus));
    }
    assert!(card.last_active_at.is_some());

    // Force the post-commit mirror race independent of OS scheduling.
    reader.sync_profile_markdown(&original)?;
    let md = std::fs::read_to_string(reader.chief_root().join("profiles/assistant.md"))?;
    assert!(md.contains(&card.notes));
    assert!(md.contains(&format!(
        "Completed: {} | Failed: {} | Rejected: {}",
        card.total_completed, card.total_failed, card.total_rejected
    )));
    Ok(())
}

struct NotifyingProvider(Arc<Notify>);

#[async_trait::async_trait]
impl EmbeddingProvider for NotifyingProvider {
    fn model(&self) -> &str {
        "test"
    }
    fn fingerprint(&self) -> String {
        "test:1".into()
    }
    fn dimensions(&self) -> Option<usize> {
        Some(1)
    }
    async fn embed(&self, inputs: &[String]) -> MemoryResult<Vec<Vec<f32>>> {
        // No await after signaling: the search continues on this same poll
        // straight into the contended vector write.
        self.0.notify_one();
        Ok(vec![vec![1.0]; inputs.len()])
    }
}

#[tokio::test(flavor = "current_thread")]
async fn chief_search_yields_while_an_independent_writer_holds_sqlite() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let embedded = Arc::new(Notify::new());
    let memory =
        bridge(dir.path()).with_embedding_provider(Arc::new(NotifyingProvider(embedded.clone())));
    memory.record_structured_event(
        ASSISTANT,
        DigestCategory::Decision,
        "topic",
        "summary",
        vec![],
        None,
    )?;
    memory
        .set_vector_config(VectorModelConfigWrite {
            enabled: true,
            provider_kind: VectorProviderKind::LocalOllama,
            model: "test".into(),
            endpoint: "http://127.0.0.1".into(),
            dimensions: Some(1),
            api_key: None,
        })
        .await?;

    // WAL permits the search/embedding reads. Only the vector INSERT must wait.
    let mut other = Connection::open(memory.store.path())?;
    let lock = other.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut search =
        tokio::spawn(async move { memory.search_chief_memory("topic", false, 1).await });
    tokio::select! {
        result = &mut search => panic!("search finished before the writer released SQLite: {result:?}"),
        notified = tokio::time::timeout(Duration::from_secs(10), embedded.notified()) => {
            notified.expect("search never reached vector indexing");
            assert!(!search.is_finished(), "the worker stalled until SQLite timed out");
        }
    }
    lock.rollback()?;
    let response = search.await??;
    assert!(response.vector_enabled);
    assert!(response.degraded.is_none());
    assert_eq!(response.hits.len(), 1);
    assert_eq!(response.hits[0].matched_by, "hybrid");
    Ok(())
}

#[tokio::test]
async fn chief_vector_config_falls_back_to_memory2_cloud_embedding_secret() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let secrets = Arc::new(InMemorySecretStore::new());
    secrets
        .set(flint_memory2::CLOUD_EMBEDDING_SECRET_NAME, "sk-shared-cloud-9999")
        .await?;

    let bridge = ChiefMemoryBridge::new(
        SuperAgentStore::at(dir.path().join("ledger.db")),
        dir.path().join("chief"),
        secrets,
    );
    let saved = bridge
        .set_vector_config(VectorModelConfigWrite {
            enabled: true,
            provider_kind: VectorProviderKind::CloudOpenAi,
            endpoint: "https://example.test/v1/embeddings".into(),
            model: "qwen3-vl-embedding-8b".into(),
            dimensions: Some(4096),
            api_key: None,
        })
        .await?;
    assert!(saved.has_api_key, "should fall back to Memory 2.0 cloud embedding key");
    assert_eq!(saved.api_key_masked.as_deref(), Some("sk…9999"));
    Ok(())
}

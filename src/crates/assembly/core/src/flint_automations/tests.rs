use std::sync::{Arc, Mutex};

use chrono::{Duration, SecondsFormat, Utc};
use serde_json::json;
use tempfile::TempDir;

use super::evaluator::{condition_matches, AutomationEngine, EventMatcher, ItemWakeSink};
use super::service::AutomationService;
use super::store::AutomationStore;
use super::types::*;
use crate::service::cron::{CronJobTarget, CronLaunchSpec, CronSchedule, CronWorkspaceRef};

fn store(dir: &TempDir) -> AutomationStore {
    AutomationStore::at(dir.path().join("flint_automations.db"))
}

fn target() -> CronJobTarget {
    CronJobTarget::Workspace {
        workspace: CronWorkspaceRef {
            workspace_id: Some("workspace-1".to_string()),
            workspace_path: String::new(),
            project_workspace_path: None,
            execution_target: None,
            remote_connection_id: None,
            remote_ssh_host: None,
        },
        launch: CronLaunchSpec::default(),
    }
}

fn input(trigger: AutomationTrigger, item_id: Option<&str>) -> AutomationInput {
    AutomationInput {
        name: "Review pull requests".to_string(),
        prompt: "Review the pull request".to_string(),
        target: target(),
        trigger,
        enabled: true,
        item_id: item_id.map(str::to_string),
    }
}

fn webhook_trigger(path: &str, secret: &str, wake_item_on_failure: bool) -> AutomationTrigger {
    AutomationTrigger::Event {
        event: EventTrigger::Webhook {
            path: path.to_string(),
            secret: secret.to_string(),
            wake_item_on_failure,
            conditions: Vec::new(),
        },
    }
}

fn github_trigger(events: Vec<GithubEvent>, conditions: Vec<EventCondition>) -> AutomationTrigger {
    AutomationTrigger::Event {
        event: EventTrigger::Github {
            repository: "acme/app".to_string(),
            events,
            wake_item_on_failure: true,
            conditions,
        },
    }
}

#[derive(Default)]
struct RecordingSink {
    wakes: Mutex<Vec<ItemWake>>,
    creates: Mutex<Vec<ItemCreate>>,
    fail_wake: bool,
}

impl ItemWakeSink for RecordingSink {
    fn wake_item(&self, wake: ItemWake) -> Result<(), String> {
        if self.fail_wake {
            return Err("wake endpoint unavailable".to_string());
        }
        self.wakes.lock().unwrap().push(wake);
        Ok(())
    }

    fn create_item(&self, item: ItemCreate) -> Result<(), String> {
        self.creates.lock().unwrap().push(item);
        Ok(())
    }
}

fn github_event(delivery_id: &str) -> AutomationEvent {
    AutomationEvent::github(
        "pull_request",
        "acme/app",
        Some("opened".to_string()),
        Some(delivery_id.to_string()),
        json!({ "action": "opened", "pull_request": { "draft": false, "title": "fix crash" } }),
    )
}

#[test]
fn persists_automation_and_never_stores_plaintext_secret() {
    let dir = tempfile::tempdir().unwrap();
    let store = store(&dir);
    let service = AutomationService::new(store.clone());
    let view = service
        .create(input(
            webhook_trigger("/hooks/flint", "super-secret-value", true),
            None,
        ))
        .unwrap();

    assert!(view.has_webhook_secret);
    let AutomationTrigger::Event {
        event: EventTrigger::Webhook { secret, .. },
    } = &view.trigger
    else {
        panic!("expected webhook trigger");
    };
    assert_eq!(secret, SECRET_MASK);

    let raw = std::fs::read(store.path()).unwrap();
    assert!(!String::from_utf8_lossy(&raw).contains("super-secret-value"));

    let loaded = service.automation(&view.id).unwrap();
    assert!(loaded.verify_webhook_secret("super-secret-value"));
    assert!(!loaded.verify_webhook_secret("wrong-secret"));
    assert_eq!(
        loaded.webhook_secret_hash.as_deref().map(str::len),
        Some(64)
    );

    let reopened = AutomationService::new(AutomationStore::at(store.path().to_path_buf()));
    assert_eq!(reopened.list().unwrap().len(), 1);
}

#[test]
fn github_legacy_event_aliases_round_trip_to_canonical_names() {
    let trigger: AutomationTrigger = serde_json::from_value(json!({
        "kind": "event",
        "event": {
            "kind": "github",
            "repository": "acme/app",
            "events": ["pr_event", "ci_status"],
            "wakeItemOnFailure": true
        }
    }))
    .unwrap();
    let AutomationTrigger::Event {
        event: EventTrigger::Github { events, .. },
    } = &trigger
    else {
        panic!("expected github trigger");
    };
    assert_eq!(
        events.as_slice(),
        &[GithubEvent::PullRequest, GithubEvent::CheckSuite]
    );

    let serialized = serde_json::to_value(&trigger).unwrap();
    assert_eq!(
        serialized["event"]["events"],
        json!(["pull_request", "check_suite"])
    );
}

#[test]
fn conditions_cover_equals_contains_in_exists_and_missing_values() {
    let event = github_event("delivery-1");
    let cases = [
        ("action", ConditionOp::Eq, Some(json!("opened")), true),
        ("action", ConditionOp::Eq, Some(json!("closed")), false),
        (
            "body.pull_request.draft",
            ConditionOp::NotEq,
            Some(json!(true)),
            true,
        ),
        (
            "body.pull_request.title",
            ConditionOp::Contains,
            Some(json!("crash")),
            true,
        ),
        ("body.pull_request.labels", ConditionOp::Exists, None, false),
        (
            "body.pull_request.labels",
            ConditionOp::NotExists,
            None,
            true,
        ),
        (
            "repository",
            ConditionOp::In,
            Some(json!(["acme/app", "other/repo"])),
            true,
        ),
    ];
    for (path, op, value, expected) in cases {
        let condition = EventCondition {
            path: path.to_string(),
            op,
            value,
        };
        assert_eq!(
            condition_matches(&condition, &event),
            expected,
            "{path} {op:?}"
        );
    }

    let trigger = EventTrigger::Github {
        repository: "acme/app".to_string(),
        events: vec![GithubEvent::PullRequest],
        wake_item_on_failure: true,
        conditions: vec![EventCondition {
            path: "action".to_string(),
            op: ConditionOp::Eq,
            value: Some(json!("opened")),
        }],
    };
    assert!(EventMatcher::matches(&trigger, &event));
    let mut unrelated = event.clone();
    unrelated.repository = Some("other/repo".to_string());
    assert!(!EventMatcher::matches(&trigger, &unrelated));
}

#[test]
fn dispatch_wakes_once_per_delivery_and_ignores_disabled_automations() {
    let dir = tempfile::tempdir().unwrap();
    let service = AutomationService::new(store(&dir));
    let sink = Arc::new(RecordingSink::default());
    let engine = AutomationEngine::new(service.clone(), sink.clone());
    let view = service
        .create(input(
            github_trigger(vec![GithubEvent::PullRequest], Vec::new()),
            Some("item-1"),
        ))
        .unwrap();

    let event = github_event("delivery-1");
    let first = engine.dispatch_event_at(&event, 1_000).unwrap();
    assert_eq!(first.len(), 1);
    assert_eq!(first[0].status, RunStatus::Succeeded);
    assert_eq!(sink.wakes.lock().unwrap().len(), 1);
    assert_eq!(sink.wakes.lock().unwrap()[0].item_id, "item-1");

    assert!(engine.dispatch_event_at(&event, 1_001).unwrap().is_empty());

    let next = engine
        .dispatch_event_at(&github_event("delivery-2"), 1_002)
        .unwrap();
    assert_eq!(next.len(), 1);
    assert_eq!(sink.wakes.lock().unwrap().len(), 2);

    service.set_enabled(&view.id, false).unwrap();
    assert!(engine
        .dispatch_event_at(&github_event("delivery-3"), 1_003)
        .unwrap()
        .is_empty());
    assert_eq!(sink.wakes.lock().unwrap().len(), 2);
}

#[test]
fn failed_wake_creates_item_only_when_requested() {
    let dir = tempfile::tempdir().unwrap();
    let service = AutomationService::new(store(&dir));
    let sink = Arc::new(RecordingSink {
        fail_wake: true,
        ..Default::default()
    });
    let engine = AutomationEngine::new(service.clone(), sink.clone());
    service
        .create(input(
            github_trigger(vec![GithubEvent::PullRequest], Vec::new()),
            Some("item-1"),
        ))
        .unwrap();

    let runs = engine
        .dispatch_event_at(&github_event("delivery-1"), 1_000)
        .unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].status, RunStatus::Failed);
    assert_eq!(sink.creates.lock().unwrap().len(), 1);
    assert!(runs[0]
        .detail
        .as_deref()
        .unwrap_or_default()
        .contains("failure item created"));

    let dir_no_item = tempfile::tempdir().unwrap();
    let service_no_item = AutomationService::new(store(&dir_no_item));
    let sink_no_item = Arc::new(RecordingSink {
        fail_wake: true,
        ..Default::default()
    });
    let engine_no_item = AutomationEngine::new(service_no_item.clone(), sink_no_item.clone());
    service_no_item
        .create(input(
            webhook_trigger("/hooks/quiet", "secret-value", false),
            Some("item-2"),
        ))
        .unwrap();
    let event = AutomationEvent::webhook("/hooks/quiet", Some("delivery-9".into()), json!({}));
    let runs = engine_no_item.dispatch_event_at(&event, 1_000).unwrap();
    assert_eq!(runs[0].status, RunStatus::Failed);
    assert!(sink_no_item.creates.lock().unwrap().is_empty());
}

#[test]
fn wait_trigger_fires_once_at_its_deadline() {
    let dir = tempfile::tempdir().unwrap();
    let service = AutomationService::new(store(&dir));
    let sink = Arc::new(RecordingSink::default());
    let engine = AutomationEngine::new(service.clone(), sink.clone());
    let until = (Utc::now() + Duration::seconds(60)).to_rfc3339_opts(SecondsFormat::Millis, true);
    service
        .create(input(
            AutomationTrigger::Event {
                event: EventTrigger::Wait {
                    until: until.clone(),
                    reason: Some("wait for review".to_string()),
                    wake_item_on_failure: true,
                },
            },
            Some("item-wait"),
        ))
        .unwrap();
    let due_ms = parse_rfc3339_ms(&until).unwrap();

    assert!(engine.fire_due_waits(due_ms - 1).unwrap().is_empty());
    assert_eq!(engine.fire_due_waits(due_ms).unwrap().len(), 1);
    assert!(engine.fire_due_waits(due_ms + 1_000).unwrap().is_empty());
    assert_eq!(sink.wakes.lock().unwrap().len(), 1);
}

#[test]
fn schedule_firing_dedupes_per_slot() {
    let dir = tempfile::tempdir().unwrap();
    let service = AutomationService::new(store(&dir));
    let sink = Arc::new(RecordingSink::default());
    let engine = AutomationEngine::new(service.clone(), sink.clone());
    let view = service
        .create(input(
            AutomationTrigger::Schedule {
                schedule: CronSchedule::Every {
                    every_ms: 60_000,
                    anchor_ms: None,
                },
                wake_item_on_failure: true,
            },
            Some("item-schedule"),
        ))
        .unwrap();

    assert!(engine
        .fire_schedule(&view.id, 60_000, None)
        .unwrap()
        .is_some());
    assert!(engine
        .fire_schedule(&view.id, 60_000, None)
        .unwrap()
        .is_none());
    assert!(engine
        .fire_schedule(&view.id, 120_000, None)
        .unwrap()
        .is_some());
    assert_eq!(sink.wakes.lock().unwrap().len(), 2);
    assert_eq!(engine.service.runs(&view.id, None).unwrap().len(), 2);
}

#[test]
fn webhook_path_conflicts_are_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let service = AutomationService::new(store(&dir));
    service
        .create(input(
            webhook_trigger("/hooks/shared", "secret-one", true),
            None,
        ))
        .unwrap();
    let error = service
        .create(input(
            webhook_trigger("/hooks/shared", "secret-two", true),
            None,
        ))
        .unwrap_err();
    assert_eq!(error.code(), error_codes::WEBHOOK_PATH_CONFLICT);

    let other = service
        .create(input(
            webhook_trigger("/hooks/other", "secret-two", true),
            None,
        ))
        .unwrap();
    let mut update = input(webhook_trigger("/hooks/shared", "secret-three", true), None);
    update.name = "Moved".to_string();
    let error = service.update(&other.id, update).unwrap_err();
    assert_eq!(error.code(), error_codes::WEBHOOK_PATH_CONFLICT);
}

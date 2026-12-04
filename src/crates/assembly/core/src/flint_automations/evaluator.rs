//! Event matching and the wake-on-fire engine.

use std::sync::Arc;

use chrono::Utc;
use serde_json::Value;

use super::service::AutomationService;
use super::types::{
    error_codes, parse_rfc3339_ms, Automation, AutomationError, AutomationEvent, AutomationRun,
    AutomationTrigger, ConditionOp, EventCondition, EventTrigger, GithubEvent, ItemCreate,
    ItemWake, RunStatus,
};

/// Host-side sink. Implementations must never log or surface secrets.
pub trait ItemWakeSink {
    fn wake_item(&self, wake: ItemWake) -> Result<(), String>;
    fn create_item(&self, item: ItemCreate) -> Result<(), String>;
}

pub struct EventMatcher;

impl EventMatcher {
    /// Trigger-level match (kind, repository, path, conditions). The wait track
    /// is deadline-driven, so it never matches an external event.
    pub fn matches(trigger: &EventTrigger, event: &AutomationEvent) -> bool {
        let base = match trigger {
            EventTrigger::Webhook { path, .. } => {
                event.source == "webhook" && event.path.as_deref() == Some(path.as_str())
            }
            EventTrigger::Github {
                repository, events, ..
            } => {
                event.source == "github"
                    && event
                        .repository
                        .as_deref()
                        .is_some_and(|value| value.eq_ignore_ascii_case(repository))
                    && GithubEvent::from_wire(&event.kind)
                        .is_some_and(|kind| events.contains(&kind))
            }
            EventTrigger::Wait { .. } => false,
        };
        base && trigger
            .conditions()
            .iter()
            .all(|condition| condition_matches(condition, event))
    }
}

/// Evaluate one condition against the event envelope or body.
pub fn condition_matches(condition: &EventCondition, event: &AutomationEvent) -> bool {
    let root = event.as_value();
    let actual = resolve_path(&root, &event.payload, &condition.path);
    match condition.op {
        ConditionOp::Eq => condition
            .value
            .as_ref()
            .is_some_and(|expected| actual == Some(expected)),
        ConditionOp::NotEq => condition
            .value
            .as_ref()
            .map_or(true, |expected| actual != Some(expected)),
        ConditionOp::In => match (actual, condition.value.as_ref().and_then(Value::as_array)) {
            (Some(actual), Some(values)) => values.contains(actual),
            _ => false,
        },
        ConditionOp::Contains => match (actual, condition.value.as_ref()) {
            (Some(Value::String(haystack)), Some(Value::String(needle))) => {
                haystack.contains(needle)
            }
            (Some(Value::Array(values)), Some(needle)) => values.contains(needle),
            (Some(Value::Object(map)), Some(Value::String(key))) => map.contains_key(key),
            _ => false,
        },
        ConditionOp::Exists => actual.is_some(),
        ConditionOp::NotExists => actual.is_none(),
    }
}

fn resolve_path<'a>(root: &'a Value, body: &'a Value, path: &str) -> Option<&'a Value> {
    let path = path.trim();
    if path == "body" {
        return Some(body);
    }
    if let Some(rest) = path.strip_prefix("body.") {
        return resolve_in(body, rest);
    }
    resolve_in(root, path).or_else(|| resolve_in(body, path))
}

fn resolve_in<'a>(value: &'a Value, path: &str) -> Option<&'a Value> {
    let mut current = value;
    for segment in path.split('.') {
        current = match current {
            Value::Object(map) => map.get(segment)?,
            Value::Array(items) => items.get(segment.parse::<usize>().ok()?)?,
            _ => return None,
        };
    }
    Some(current)
}

pub struct AutomationEngine<S: ItemWakeSink> {
    pub service: AutomationService,
    pub sink: Arc<S>,
}

impl<S: ItemWakeSink> AutomationEngine<S> {
    pub fn new(service: AutomationService, sink: Arc<S>) -> Self {
        Self { service, sink }
    }

    pub fn dispatch_event(
        &self,
        event: &AutomationEvent,
    ) -> Result<Vec<AutomationRun>, AutomationError> {
        self.dispatch_event_at(event, Utc::now().timestamp_millis())
    }

    /// Match every enabled event automation, claim the delivery per
    /// automation, and wake the bound item at most once per delivery.
    pub fn dispatch_event_at(
        &self,
        event: &AutomationEvent,
        now_ms: i64,
    ) -> Result<Vec<AutomationRun>, AutomationError> {
        let automations = self
            .service
            .store()
            .list_enabled()
            .map_err(|error| AutomationError::store(error))?;
        let delivery_key = event.dedupe_key();
        let mut runs = Vec::new();
        for automation in automations {
            let AutomationTrigger::Event { event: trigger } = &automation.trigger else {
                continue;
            };
            if !EventMatcher::matches(trigger, event) {
                continue;
            }
            let dedupe_key = format!("{}:{delivery_key}", trigger.kind());
            if !self.claim(&automation.id, &dedupe_key, now_ms)? {
                continue;
            }
            let reason = describe_event(event);
            runs.push(self.execute(
                &automation,
                trigger.kind(),
                dedupe_key,
                Some(event.clone()),
                reason,
                now_ms,
            ));
        }
        Ok(runs)
    }

    /// Called by the existing scheduled-jobs runtime when a schedule fires.
    /// `dedupe_key` defaults to the slot timestamp.
    pub fn fire_schedule(
        &self,
        automation_id: &str,
        scheduled_for_ms: i64,
        dedupe_key: Option<&str>,
    ) -> Result<Option<AutomationRun>, AutomationError> {
        let now_ms = Utc::now().timestamp_millis();
        let automation = self.service.automation(automation_id)?;
        if !automation.enabled {
            return Ok(None);
        }
        if automation.trigger.schedule().is_none() {
            return Err(AutomationError::new(
                error_codes::SCHEDULE_MISMATCH,
                format!("automation is not schedule-driven: {automation_id}"),
            ));
        }
        let key = dedupe_key
            .map(str::to_string)
            .unwrap_or_else(|| format!("schedule:{scheduled_for_ms}"));
        if !self.claim(automation_id, &key, now_ms)? {
            return Ok(None);
        }
        Ok(Some(self.execute(
            &automation,
            "schedule",
            key,
            None,
            format!("scheduled slot {scheduled_for_ms}"),
            now_ms,
        )))
    }

    /// Fire enabled wait triggers whose deadline has passed. Safe to call on a
    /// timer: the dedupe cursor makes each deadline one-shot.
    pub fn fire_due_waits(&self, now_ms: i64) -> Result<Vec<AutomationRun>, AutomationError> {
        let automations = self
            .service
            .store()
            .list_enabled()
            .map_err(|error| AutomationError::store(error))?;
        let mut runs = Vec::new();
        for automation in automations {
            let AutomationTrigger::Event {
                event: EventTrigger::Wait { until, .. },
            } = &automation.trigger
            else {
                continue;
            };
            let Some(until_ms) = parse_rfc3339_ms(until) else {
                continue;
            };
            if until_ms > now_ms {
                continue;
            }
            let key = format!("wait:{until_ms}");
            if !self.claim(&automation.id, &key, now_ms)? {
                continue;
            }
            let event = AutomationEvent::wait_due(until.clone());
            runs.push(self.execute(
                &automation,
                "wait",
                key,
                Some(event),
                format!("wait deadline reached ({until})"),
                now_ms,
            ));
        }
        Ok(runs)
    }

    fn claim(
        &self,
        automation_id: &str,
        dedupe_key: &str,
        now_ms: i64,
    ) -> Result<bool, AutomationError> {
        self.service
            .store()
            .claim(automation_id, dedupe_key, now_ms)
            .map_err(|error| AutomationError::store(error))
    }

    fn execute(
        &self,
        automation: &Automation,
        trigger_kind: &str,
        dedupe_key: String,
        event: Option<AutomationEvent>,
        reason: String,
        now_ms: i64,
    ) -> AutomationRun {
        let mut status = RunStatus::Succeeded;
        let mut detail = None;
        let mut wake_error = None;

        match automation.item_id.as_deref() {
            Some(item_id) => {
                let wake = ItemWake {
                    automation_id: automation.id.clone(),
                    item_id: item_id.to_string(),
                    prompt: automation.prompt.clone(),
                    reason: reason.clone(),
                    event: event.clone(),
                };
                if let Err(error) = self.sink.wake_item(wake) {
                    let message = sanitize(&error);
                    status = RunStatus::Failed;
                    detail = Some(format!("wake failed: {message}"));
                    wake_error = Some(message);
                }
            }
            None => {
                detail = Some("no bound item; event recorded".to_string());
            }
        }

        if let Some(message) = wake_error {
            if automation.trigger.wake_item_on_failure() {
                let item = ItemCreate {
                    automation_id: automation.id.clone(),
                    title: format!("Automation failed: {}", automation.name),
                    body: format!("{}\n\nFailure: {message}", automation.prompt),
                    reason,
                };
                match self.sink.create_item(item) {
                    Ok(()) => {
                        detail = Some(format!("wake failed: {message}; failure item created"))
                    }
                    Err(error) => {
                        detail = Some(format!(
                            "wake failed: {message}; failure item creation failed: {}",
                            sanitize(&error)
                        ))
                    }
                }
            }
        }

        let mut run = AutomationRun {
            id: 0,
            automation_id: automation.id.clone(),
            dedupe_key,
            trigger_kind: trigger_kind.to_string(),
            status,
            detail,
            event: event.as_ref().map(AutomationEvent::envelope),
            started_at_ms: now_ms,
            finished_at_ms: now_ms,
        };
        if let Err(error) = self.service.store().record_run(&mut run) {
            log::warn!(
                "automation {} fired but its run history was not recorded: {}",
                automation.id,
                sanitize(&error.to_string())
            );
        }
        match run.status {
            RunStatus::Succeeded => log::info!(
                "automation {} fired (trigger={}, run={})",
                automation.id,
                trigger_kind,
                run.id
            ),
            RunStatus::Failed => log::warn!(
                "automation {} failed (trigger={}, run={}): {}",
                automation.id,
                trigger_kind,
                run.id,
                run.detail.as_deref().unwrap_or("unknown error")
            ),
        }
        run
    }
}

fn describe_event(event: &AutomationEvent) -> String {
    match event.source.as_str() {
        "github" => format!(
            "GitHub {} on {}",
            event.kind,
            event.repository.as_deref().unwrap_or("unknown repository")
        ),
        "webhook" => format!(
            "webhook {}",
            event.path.as_deref().unwrap_or("unknown path")
        ),
        other => format!("{other} event {}", event.kind),
    }
}

fn sanitize(message: &str) -> String {
    let cleaned: String = message
        .chars()
        .filter(|character| !character.is_control())
        .take(500)
        .collect();
    if cleaned.trim().is_empty() {
        "unknown error".to_string()
    } else {
        cleaned
    }
}

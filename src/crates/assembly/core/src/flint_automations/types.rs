//! Data types for Flint automations.
//!
//! Wire shapes follow `src/web-ui/src/app/components/scheduled-jobs/automationTrigger.ts`:
//! `AutomationTrigger = { kind: "schedule", schedule } | { kind: "event", event }`
//! with event variants `webhook` / `github` / `wait`.

use std::fmt;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::service::cron::{CronJobTarget, CronSchedule};

/// Replacement written into rendered automation views for stored secrets.
pub const SECRET_MASK: &str = "********";

const MAX_NAME: usize = 120;
const MAX_PROMPT: usize = 20_000;
const MAX_CONDITIONS: usize = 20;

pub mod error_codes {
    pub const INVALID_AUTOMATION: &str = "invalid_automation";
    pub const INVALID_TRIGGER: &str = "invalid_trigger";
    pub const INVALID_TARGET: &str = "invalid_target";
    pub const INVALID_CONDITION: &str = "invalid_condition";
    pub const WEBHOOK_PATH_CONFLICT: &str = "webhook_path_conflict";
    pub const NOT_FOUND: &str = "not_found";
    pub const STORE: &str = "store";
    pub const SCHEDULE_MISMATCH: &str = "schedule_mismatch";
}

/// Small typed error shared by the service, store, and engine.
#[derive(Debug, Clone)]
pub struct AutomationError {
    code: &'static str,
    message: String,
}

impl AutomationError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn invalid(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(code, message)
    }

    pub fn not_found(id: &str) -> Self {
        Self::new(
            error_codes::NOT_FOUND,
            format!("automation not found: {id}"),
        )
    }

    pub fn store(error: impl fmt::Display) -> Self {
        Self::new(
            error_codes::STORE,
            format!("automation store unavailable: {error}"),
        )
    }

    pub fn code(&self) -> &'static str {
        self.code
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for AutomationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for AutomationError {}

fn default_true() -> bool {
    true
}

pub fn sha256_hex(value: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(value.as_bytes());
    hex::encode(hasher.finalize())
}

/// Constant-time comparison over the hex digest bytes.
fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut difference = 0u8;
    for (a, b) in left.iter().zip(right) {
        difference |= a ^ b;
    }
    difference == 0
}

/// Hashing and verification helper for webhook secrets.
///
/// Plaintext secrets are never persisted: creation stores only
/// `SHA-256(secret)`, and ingress compares hashes in constant time.
pub struct WebhookSecret;

impl WebhookSecret {
    pub fn hash(plaintext: &str) -> String {
        sha256_hex(plaintext)
    }

    pub fn verify(plaintext: &str, stored_hash: &str) -> bool {
        constant_time_eq(
            WebhookSecret::hash(plaintext).as_bytes(),
            stored_hash.as_bytes(),
        )
    }
}

/// GitHub events the UI can select. Aliases accept older payload spellings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GithubEvent {
    #[serde(alias = "pr_event")]
    PullRequest,
    #[serde(alias = "ci_status")]
    CheckSuite,
}

impl GithubEvent {
    pub const ALL: [Self; 2] = [Self::PullRequest, Self::CheckSuite];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::PullRequest => "pull_request",
            Self::CheckSuite => "check_suite",
        }
    }

    /// Canonical or legacy spelling from an event `kind`.
    pub fn from_wire(value: &str) -> Option<Self> {
        match value.trim() {
            "pull_request" | "pr_event" => Some(Self::PullRequest),
            "check_suite" | "ci_status" => Some(Self::CheckSuite),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ConditionOp {
    #[serde(rename = "=")]
    Eq,
    #[serde(rename = "!=")]
    NotEq,
    #[serde(rename = "in")]
    In,
    #[serde(rename = "contains")]
    Contains,
    #[serde(rename = "exists")]
    Exists,
    #[serde(rename = "!exists")]
    NotExists,
}

impl ConditionOp {
    pub fn needs_value(self) -> bool {
        matches!(self, Self::Eq | Self::NotEq | Self::In | Self::Contains)
    }
}

/// One filter over the event envelope (`kind`, `action`, `repository`, ...) or
/// its body (`body.pull_request.draft`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventCondition {
    pub path: String,
    pub op: ConditionOp,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
}

impl EventCondition {
    pub fn validate(&self) -> Result<(), AutomationError> {
        let path = self.path.trim();
        if path.is_empty() || path.split('.').any(|segment| segment.trim().is_empty()) {
            return Err(AutomationError::invalid(
                error_codes::INVALID_CONDITION,
                "condition path must be a dotted path without empty segments",
            ));
        }
        if self.op.needs_value() && self.value.is_none() {
            return Err(AutomationError::invalid(
                error_codes::INVALID_CONDITION,
                format!("condition `{}` requires a value", path),
            ));
        }
        if self.op == ConditionOp::In && !self.value.as_ref().is_some_and(Value::is_array) {
            return Err(AutomationError::invalid(
                error_codes::INVALID_CONDITION,
                "condition `in` requires an array value",
            ));
        }
        Ok(())
    }
}

fn validate_conditions(conditions: &[EventCondition]) -> Result<(), AutomationError> {
    if conditions.len() > MAX_CONDITIONS {
        return Err(AutomationError::invalid(
            error_codes::INVALID_TRIGGER,
            format!("at most {MAX_CONDITIONS} conditions are supported"),
        ));
    }
    conditions.iter().try_for_each(EventCondition::validate)
}

pub fn is_webhook_path(value: &str) -> bool {
    let path = value.trim();
    path.starts_with('/') && !path.chars().any(char::is_whitespace)
}

pub fn is_github_repository(value: &str) -> bool {
    let repository = value.trim();
    let mut parts = repository.split('/');
    matches!(
        (parts.next(), parts.next(), parts.next()),
        (Some(owner), Some(name), None)
            if !owner.is_empty()
                && !name.is_empty()
                && !repository.chars().any(char::is_whitespace)
    )
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum EventTrigger {
    Webhook {
        path: String,
        secret: String,
        #[serde(rename = "wakeItemOnFailure", default = "default_true")]
        wake_item_on_failure: bool,
        #[serde(rename = "where", default, skip_serializing_if = "Vec::is_empty")]
        conditions: Vec<EventCondition>,
    },
    Github {
        repository: String,
        events: Vec<GithubEvent>,
        #[serde(rename = "wakeItemOnFailure", default = "default_true")]
        wake_item_on_failure: bool,
        #[serde(rename = "where", default, skip_serializing_if = "Vec::is_empty")]
        conditions: Vec<EventCondition>,
    },
    Wait {
        until: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        #[serde(rename = "wakeItemOnFailure", default = "default_true")]
        wake_item_on_failure: bool,
    },
}

impl EventTrigger {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Webhook { .. } => "webhook",
            Self::Github { .. } => "github",
            Self::Wait { .. } => "wait",
        }
    }

    pub fn wake_item_on_failure(&self) -> bool {
        match self {
            Self::Webhook {
                wake_item_on_failure,
                ..
            }
            | Self::Github {
                wake_item_on_failure,
                ..
            }
            | Self::Wait {
                wake_item_on_failure,
                ..
            } => *wake_item_on_failure,
        }
    }

    pub fn conditions(&self) -> &[EventCondition] {
        match self {
            Self::Webhook { conditions, .. } | Self::Github { conditions, .. } => conditions,
            Self::Wait { .. } => &[],
        }
    }

    pub fn validate(&self, now_ms: i64) -> Result<(), AutomationError> {
        match self {
            Self::Webhook {
                path,
                secret,
                conditions,
                ..
            } => {
                if !is_webhook_path(path) {
                    return Err(AutomationError::invalid(
                        error_codes::INVALID_TRIGGER,
                        "webhook path must start with `/` and contain no whitespace",
                    ));
                }
                if secret.trim().is_empty() {
                    return Err(AutomationError::invalid(
                        error_codes::INVALID_TRIGGER,
                        "webhook secret is required",
                    ));
                }
                validate_conditions(conditions)
            }
            Self::Github {
                repository,
                events,
                conditions,
                ..
            } => {
                if !is_github_repository(repository) {
                    return Err(AutomationError::invalid(
                        error_codes::INVALID_TRIGGER,
                        "GitHub repository must be `owner/name`",
                    ));
                }
                if events.is_empty() {
                    return Err(AutomationError::invalid(
                        error_codes::INVALID_TRIGGER,
                        "select at least one GitHub event",
                    ));
                }
                validate_conditions(conditions)
            }
            Self::Wait { until, .. } => {
                let deadline = parse_rfc3339_ms(until).ok_or_else(|| {
                    AutomationError::invalid(
                        error_codes::INVALID_TRIGGER,
                        "wait deadline must be an RFC 3339 timestamp",
                    )
                })?;
                if deadline <= now_ms {
                    return Err(AutomationError::invalid(
                        error_codes::INVALID_TRIGGER,
                        "wait deadline must be in the future",
                    ));
                }
                Ok(())
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum AutomationTrigger {
    Schedule {
        schedule: CronSchedule,
        #[serde(rename = "wakeItemOnFailure", default = "default_true")]
        wake_item_on_failure: bool,
    },
    Event {
        event: EventTrigger,
    },
}

impl AutomationTrigger {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Schedule { .. } => "schedule",
            Self::Event { event } => event.kind(),
        }
    }

    pub fn wake_item_on_failure(&self) -> bool {
        match self {
            Self::Schedule {
                wake_item_on_failure,
                ..
            } => *wake_item_on_failure,
            Self::Event { event } => event.wake_item_on_failure(),
        }
    }

    pub fn validate(&self, now_ms: i64) -> Result<(), AutomationError> {
        match self {
            Self::Schedule { schedule, .. } => match schedule {
                CronSchedule::At { at } => {
                    if parse_rfc3339_ms(at).is_none() {
                        return Err(AutomationError::invalid(
                            error_codes::INVALID_TRIGGER,
                            "schedule `at` must be an RFC 3339 timestamp",
                        ));
                    }
                    Ok(())
                }
                CronSchedule::Every { every_ms, .. } => {
                    if *every_ms == 0 {
                        return Err(AutomationError::invalid(
                            error_codes::INVALID_TRIGGER,
                            "schedule interval must be greater than zero",
                        ));
                    }
                    Ok(())
                }
                CronSchedule::Cron { expr, .. } => {
                    if expr.trim().is_empty() {
                        return Err(AutomationError::invalid(
                            error_codes::INVALID_TRIGGER,
                            "cron expression is required",
                        ));
                    }
                    Ok(())
                }
            },
            Self::Event { event } => event.validate(now_ms),
        }
    }

    pub fn schedule(&self) -> Option<&CronSchedule> {
        match self {
            Self::Schedule { schedule, .. } => Some(schedule),
            Self::Event { .. } => None,
        }
    }

    pub fn wait_until_ms(&self) -> Option<i64> {
        match self {
            Self::Event {
                event: EventTrigger::Wait { until, .. },
            } => parse_rfc3339_ms(until),
            _ => None,
        }
    }
}

pub fn parse_rfc3339_ms(value: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(value.trim())
        .ok()
        .map(|parsed| parsed.with_timezone(&Utc).timestamp_millis())
}

/// Normalized event handed to the matcher and engine.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationEvent {
    pub kind: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_id: Option<String>,
    #[serde(default)]
    pub payload: Value,
}

impl AutomationEvent {
    pub fn webhook(path: impl Into<String>, delivery_id: Option<String>, payload: Value) -> Self {
        Self {
            kind: "webhook".to_string(),
            source: "webhook".to_string(),
            action: None,
            path: Some(path.into()),
            repository: None,
            delivery_id,
            payload,
        }
    }

    pub fn github(
        kind: impl Into<String>,
        repository: impl Into<String>,
        action: Option<String>,
        delivery_id: Option<String>,
        payload: Value,
    ) -> Self {
        let kind = kind.into();
        let kind = GithubEvent::from_wire(&kind)
            .map(|event| event.as_str().to_string())
            .unwrap_or(kind);
        Self {
            kind,
            source: "github".to_string(),
            action,
            path: None,
            repository: Some(repository.into()),
            delivery_id,
            payload,
        }
    }

    pub fn wait_due(until: impl Into<String>) -> Self {
        Self {
            kind: "wait".to_string(),
            source: "wait".to_string(),
            action: Some("due".to_string()),
            path: None,
            repository: None,
            delivery_id: None,
            payload: serde_json::json!({ "until": until.into() }),
        }
    }

    /// Envelope without the body, used for persisted run history.
    pub fn envelope(&self) -> Self {
        Self {
            payload: Value::Null,
            ..self.clone()
        }
    }

    /// Stable dedupe token: the provider delivery id when present, otherwise a
    /// hash of the canonical event JSON.
    pub fn dedupe_key(&self) -> String {
        if let Some(delivery_id) = self
            .delivery_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            return format!("delivery:{delivery_id}");
        }
        let canonical = serde_json::to_string(self).unwrap_or_default();
        format!("payload:{}", sha256_hex(&canonical))
    }

    /// JSON view used by `EventCondition` paths.
    ///
    /// Optional envelope fields are omitted, not serialized as `null`, so
    /// `exists`/`!exists` distinguish "present" from "not applicable".
    pub fn as_value(&self) -> Value {
        let mut value = serde_json::Map::new();
        value.insert("kind".to_string(), Value::String(self.kind.clone()));
        value.insert("source".to_string(), Value::String(self.source.clone()));
        for (key, field) in [
            ("action", self.action.as_ref()),
            ("path", self.path.as_ref()),
            ("repository", self.repository.as_ref()),
            ("delivery_id", self.delivery_id.as_ref()),
        ] {
            if let Some(field) = field {
                value.insert(key.to_string(), Value::String(field.to_string()));
            }
        }
        value.insert("body".to_string(), self.payload.clone());
        Value::Object(value)
    }
}

/// Wake request for an item bound to an automation.
#[derive(Debug, Clone)]
pub struct ItemWake {
    pub automation_id: String,
    pub item_id: String,
    pub prompt: String,
    pub reason: String,
    pub event: Option<AutomationEvent>,
}

/// Item created when a wake fails and `wakeItemOnFailure` is enabled.
#[derive(Debug, Clone)]
pub struct ItemCreate {
    pub automation_id: String,
    pub title: String,
    pub body: String,
    pub reason: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    Succeeded,
    Failed,
}

impl RunStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
        }
    }

    pub fn from_str(value: &str) -> Option<Self> {
        match value {
            "succeeded" => Some(Self::Succeeded),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRun {
    #[serde(default)]
    pub id: i64,
    pub automation_id: String,
    pub dedupe_key: String,
    pub trigger_kind: String,
    pub status: RunStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event: Option<AutomationEvent>,
    pub started_at_ms: i64,
    pub finished_at_ms: i64,
}

/// Persisted automation. `webhook_secret_hash` is never serialized; the wire
/// view masks the plaintext secret entirely.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Automation {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub prompt: String,
    pub target: CronJobTarget,
    pub trigger: AutomationTrigger,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(skip)]
    pub webhook_secret_hash: Option<String>,
}

impl Automation {
    pub fn from_input(
        id: String,
        input: AutomationInput,
        now_ms: i64,
    ) -> Result<Self, AutomationError> {
        input.validate_at(now_ms)?;
        let mut automation = Self {
            id,
            name: input.name.trim().to_string(),
            enabled: input.enabled,
            prompt: input.prompt.trim().to_string(),
            target: input.target,
            trigger: input.trigger,
            item_id: input
                .item_id
                .map(|item| item.trim().to_string())
                .filter(|item| !item.is_empty()),
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
            webhook_secret_hash: None,
        };
        automation.refresh_webhook_secret_hash();
        Ok(automation)
    }

    /// Replace editable fields, preserving identity and creation time.
    pub fn apply_input(
        &mut self,
        input: AutomationInput,
        now_ms: i64,
    ) -> Result<(), AutomationError> {
        input.validate_at(now_ms)?;
        self.name = input.name.trim().to_string();
        self.enabled = input.enabled;
        self.prompt = input.prompt.trim().to_string();
        self.target = input.target;
        self.trigger = input.trigger;
        self.item_id = input
            .item_id
            .map(|item| item.trim().to_string())
            .filter(|item| !item.is_empty());
        self.updated_at_ms = now_ms;
        self.refresh_webhook_secret_hash();
        Ok(())
    }

    fn refresh_webhook_secret_hash(&mut self) {
        self.webhook_secret_hash = match &self.trigger {
            AutomationTrigger::Event {
                event: EventTrigger::Webhook { secret, .. },
            } if !secret.is_empty() => Some(WebhookSecret::hash(secret)),
            _ => None,
        };
    }

    pub fn webhook_path(&self) -> Option<&str> {
        match &self.trigger {
            AutomationTrigger::Event {
                event: EventTrigger::Webhook { path, .. },
            } => Some(path),
            _ => None,
        }
    }

    /// Verify a presented webhook secret against the stored digest.
    pub fn verify_webhook_secret(&self, presented: &str) -> bool {
        // Freshly created automations still hold plaintext; loaded ones hold
        // only the digest.
        if let AutomationTrigger::Event {
            event: EventTrigger::Webhook { secret, .. },
        } = &self.trigger
        {
            if !secret.is_empty() {
                return WebhookSecret::verify(presented, &WebhookSecret::hash(secret));
            }
        }
        self.webhook_secret_hash
            .as_deref()
            .is_some_and(|stored| WebhookSecret::verify(presented, stored))
    }

    /// Render-safe view: webhook plaintext replaced by `SECRET_MASK`.
    pub fn view(&self) -> AutomationView {
        let has_webhook_secret = self.webhook_secret_hash.is_some()
            || matches!(
                &self.trigger,
                AutomationTrigger::Event {
                    event: EventTrigger::Webhook { secret, .. },
                } if !secret.is_empty()
            );
        let mut trigger = self.trigger.clone();
        if let AutomationTrigger::Event {
            event: EventTrigger::Webhook { secret, .. },
        } = &mut trigger
        {
            *secret = SECRET_MASK.to_string();
        }
        AutomationView {
            id: self.id.clone(),
            name: self.name.clone(),
            enabled: self.enabled,
            prompt: self.prompt.clone(),
            target: self.target.clone(),
            trigger,
            item_id: self.item_id.clone(),
            created_at_ms: self.created_at_ms,
            updated_at_ms: self.updated_at_ms,
            has_webhook_secret,
        }
    }
}

/// Create/update payload. `enabled` defaults to true, matching the editor.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationInput {
    pub name: String,
    pub prompt: String,
    pub target: CronJobTarget,
    pub trigger: AutomationTrigger,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
}

impl AutomationInput {
    pub fn validate(&self) -> Result<(), AutomationError> {
        self.validate_at(Utc::now().timestamp_millis())
    }

    pub fn validate_at(&self, now_ms: i64) -> Result<(), AutomationError> {
        if self.name.trim().is_empty() {
            return Err(AutomationError::invalid(
                error_codes::INVALID_AUTOMATION,
                "automation name is required",
            ));
        }
        if self.name.trim().chars().count() > MAX_NAME {
            return Err(AutomationError::invalid(
                error_codes::INVALID_AUTOMATION,
                format!("automation name must be at most {MAX_NAME} characters"),
            ));
        }
        if self.prompt.trim().is_empty() {
            return Err(AutomationError::invalid(
                error_codes::INVALID_AUTOMATION,
                "automation prompt is required",
            ));
        }
        if self.prompt.chars().count() > MAX_PROMPT {
            return Err(AutomationError::invalid(
                error_codes::INVALID_AUTOMATION,
                format!("automation prompt must be at most {MAX_PROMPT} characters"),
            ));
        }
        if self
            .item_id
            .as_deref()
            .is_some_and(|item| item.trim().is_empty())
        {
            return Err(AutomationError::invalid(
                error_codes::INVALID_AUTOMATION,
                "bound item id must not be empty",
            ));
        }
        validate_target(&self.target)?;
        self.trigger.validate(now_ms)
    }
}

fn validate_target(target: &CronJobTarget) -> Result<(), AutomationError> {
    match target {
        CronJobTarget::Session { session_id, .. } if session_id.trim().is_empty() => {
            Err(AutomationError::invalid(
                error_codes::INVALID_TARGET,
                "session target requires a session id",
            ))
        }
        CronJobTarget::Workspace { workspace, .. }
            if workspace
                .workspace_id
                .as_deref()
                .unwrap_or_default()
                .trim()
                .is_empty()
                && workspace.workspace_path.trim().is_empty()
                && workspace.remote_connection_id.is_none() =>
        {
            Err(AutomationError::invalid(
                error_codes::INVALID_TARGET,
                "workspace target requires a workspace reference",
            ))
        }
        _ => Ok(()),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationView {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub prompt: String,
    pub target: CronJobTarget,
    pub trigger: AutomationTrigger,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub has_webhook_secret: bool,
}

pub type CreateAutomationRequest = AutomationInput;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAutomationRequest {
    pub id: String,
    #[serde(flatten)]
    pub input: AutomationInput,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListAutomationsRequest {}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListAutomationsResponse {
    pub automations: Vec<AutomationView>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunsRequest {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunsResponse {
    pub runs: Vec<AutomationRun>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetAutomationEnabledRequest {
    pub id: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetAutomationRequest {
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteAutomationRequest {
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteAutomationResponse {
    pub deleted: bool,
}

use std::collections::{BTreeMap, HashSet};
use std::time::Duration;

use agent_client_protocol::schema::{
    CreateElicitationRequest, ElicitationContentValue, ElicitationMode, ElicitationPropertySchema,
    EnumOption, MultiSelectItems, RequestPermissionRequest,
};
use agent_client_protocol::Error;
use dashmap::DashMap;
use openbitfun_core::service::host_bridges::user_input_manager::{
    get_user_input_manager, wait_for_user_question_response, PendingUserQuestion,
    UserQuestionWaitOutcome,
};
use openbitfun_core::infrastructure::events::{emit_global_event, BackendEvent};
use openbitfun_events::{ToolEventData, ToolEventIdentity};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, watch};

// ACP 0.12 does not register the unstable elicitation request on its connection builder.
#[derive(
    Debug, Clone, serde::Deserialize, serde::Serialize, agent_client_protocol::JsonRpcRequest,
)]
#[request(method = "elicitation/create", response = ElicitReply)]
#[serde(transparent)]
pub(in super::super) struct Elicit(pub(in super::super) CreateElicitationRequest);

#[derive(
    Debug, Clone, serde::Deserialize, serde::Serialize, agent_client_protocol::JsonRpcResponse,
)]
#[serde(transparent)]
pub(in super::super) struct ElicitReply(
    pub(in super::super) agent_client_protocol::schema::CreateElicitationResponse,
);

use super::warning;

pub(in super::super) struct Question {
    fields: Vec<Field>,
}

struct Field {
    key: String,
    title: String,
    description: Option<String>,
    kind: Kind,
    choices: Vec<Choice>,
    min: u64,
    max: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Single,
    Multiple,
    Boolean,
    Text,
}

struct Choice {
    label: String,
    value: String,
    warning: Option<String>,
}

impl Choice {
    fn new(label: String, value: String) -> Self {
        Self {
            label,
            value,
            warning: None,
        }
    }
}

impl Field {
    fn normalize_labels(&mut self) -> Result<(), Error> {
        let mut values = HashSet::new();
        if self
            .choices
            .iter()
            .any(|choice| choice.value.is_empty() || !values.insert(&choice.value))
        {
            return Err(invalid(
                "Antigravity question has missing or duplicate option IDs",
            ));
        }
        let mut labels = HashSet::new();
        if self.choices.iter().any(|choice| {
            choice.label == "Other"
                || choice.label.trim().is_empty()
                || !labels.insert(&choice.label)
        }) {
            for (index, choice) in self.choices.iter_mut().enumerate() {
                choice.label = format!(
                    "{}. {}",
                    index + 1,
                    if choice.label.is_empty() {
                        &choice.value
                    } else {
                        &choice.label
                    }
                );
            }
        }
        Ok(())
    }

    fn answer(&self, answer: &Value) -> Option<ElicitationContentValue> {
        let lookup = |answer: &str| self.choices.iter().find(|choice| choice.label == answer);
        match self.kind {
            Kind::Single => Some(lookup(answer.as_str()?)?.value.clone().into()),
            Kind::Boolean => Some((lookup(answer.as_str()?)?.value == "true").into()),
            Kind::Text => {
                let answer = answer.as_str()?;
                (self.min..=self.max)
                    .contains(&(answer.chars().count() as u64))
                    .then(|| answer.into())
            }
            Kind::Multiple => {
                let answers = answer.as_array()?;
                if !(self.min..=self.max).contains(&(answers.len() as u64)) {
                    return None;
                }
                let mut seen = HashSet::new();
                let mut values = Vec::with_capacity(answers.len());
                for answer in answers {
                    let choice = lookup(answer.as_str()?)?;
                    if !seen.insert(&choice.value) {
                        return None;
                    }
                    values.push(choice.value.clone());
                }
                Some(ElicitationContentValue::StringArray(values))
            }
        }
    }
}

impl Question {
    pub(in super::super) fn interaction(request: &RequestPermissionRequest) -> Result<Self, Error> {
        let mut field = Field {
            key: "selection".into(),
            title: request
                .tool_call
                .fields
                .title
                .clone()
                .unwrap_or_else(|| "Choose an option".into()),
            description: warning(request.meta.as_ref())
                .or_else(|| warning(request.tool_call.meta.as_ref())),
            kind: Kind::Single,
            choices: request
                .options
                .iter()
                .map(|option| Choice {
                    label: option.name.clone(),
                    value: option.option_id.to_string(),
                    warning: warning(option.meta.as_ref()),
                })
                .collect(),
            min: 1,
            max: 1,
        };
        if field.choices.is_empty() {
            return Err(invalid("Antigravity question offered no choices"));
        }
        field.normalize_labels()?;
        Ok(Self {
            fields: vec![field],
        })
    }

    pub(in super::super) fn form(request: &CreateElicitationRequest) -> Result<Self, Error> {
        let ElicitationMode::Form(form) = &request.mode else {
            return Err(invalid(
                "Flint supports Antigravity form elicitation, not URL elicitation",
            ));
        };
        let required = form
            .requested_schema
            .required
            .as_deref()
            .unwrap_or_default();
        let mut fields = Vec::with_capacity(form.requested_schema.properties.len());
        for (key, property) in &form.requested_schema.properties {
            let (title, description, kind, choices, min, max) = match property {
                ElicitationPropertySchema::String(field) => {
                    if let Some(options) = &field.one_of {
                        (
                            &field.title,
                            &field.description,
                            Kind::Single,
                            titled_choices(options),
                            1,
                            1,
                        )
                    } else if let Some(options) = &field.enum_values {
                        (
                            &field.title,
                            &field.description,
                            Kind::Single,
                            untitled_choices(options),
                            1,
                            1,
                        )
                    } else if field.format.is_none() && field.pattern.is_none() {
                        (
                            &field.title,
                            &field.description,
                            Kind::Text,
                            Vec::new(),
                            u64::from(field.min_length.unwrap_or(0)),
                            u64::from(field.max_length.unwrap_or(u32::MAX)),
                        )
                    } else {
                        return Err(invalid(
                            "Unsupported formatted text in Antigravity elicitation",
                        ));
                    }
                }
                ElicitationPropertySchema::Array(field) => {
                    let choices = match &field.items {
                        MultiSelectItems::Untitled(items) => untitled_choices(&items.values),
                        MultiSelectItems::Titled(items) => titled_choices(&items.options),
                        _ => return Err(invalid("Unsupported Antigravity elicitation choices")),
                    };
                    (
                        &field.title,
                        &field.description,
                        Kind::Multiple,
                        choices,
                        field.min_items.unwrap_or(0),
                        field.max_items.unwrap_or(u64::MAX),
                    )
                }
                ElicitationPropertySchema::Boolean(field) => (
                    &field.title,
                    &field.description,
                    Kind::Boolean,
                    vec![
                        Choice::new("Yes".into(), "true".into()),
                        Choice::new("No".into(), "false".into()),
                    ],
                    1,
                    1,
                ),
                _ => return Err(invalid("Unsupported field type in Antigravity elicitation")),
            };
            if kind != Kind::Text && choices.is_empty() {
                return Err(invalid("Antigravity question offered no choices"));
            }
            let mut field = Field {
                key: key.clone(),
                title: title
                    .clone()
                    .or_else(|| description.clone())
                    .unwrap_or_else(|| key.clone()),
                description: if title.is_some() {
                    description.clone()
                } else {
                    None
                },
                kind,
                choices,
                min,
                max,
            };
            field.normalize_labels()?;
            if !required.contains(key) {
                // This card requires an explicit response for every row.
                let mut label = "Skip this question".to_owned();
                while field.choices.iter().any(|choice| choice.label == label) {
                    label.push('.');
                }
                field.choices.push(Choice::new(label, String::new()));
            }
            fields.push(field);
        }
        let Some(first) = fields.first_mut() else {
            return Err(invalid("Antigravity elicitation has no questions"));
        };
        if !request.message.trim().is_empty() {
            first.description = Some(match first.description.take() {
                Some(description) => format!("{}\n{description}", request.message),
                None => request.message.clone(),
            });
        }
        if let Some(warning) = warning(request.meta.as_ref()) {
            first.description = Some(match first.description.take() {
                Some(description) => format!("{description}\n{warning}"),
                None => warning,
            });
        }
        Ok(Self { fields })
    }

    fn payload(&self) -> Value {
        let questions: Vec<_> = self
            .fields
            .iter()
            .enumerate()
            .map(|(index, field)| {
                let options: Vec<_> = field
                    .choices
                    .iter()
                    .map(|choice| {
                        json!({
                            "label": choice.label,
                            "description": choice.warning.as_deref().unwrap_or_default(),
                            "warning": choice.warning,
                        })
                    })
                    .collect();
                json!({
                    "header": format!("Question {}", index + 1),
                    "question": match &field.description {
                        Some(description) => format!("{}\n\n{description}", field.title),
                        None => field.title.clone(),
                    },
                    "multiSelect": field.kind == Kind::Multiple,
                    "options": options,
                })
            })
            .collect();
        json!({ "questions": questions })
    }

    fn answers(&self, answers: &Value) -> Result<BTreeMap<String, ElicitationContentValue>, Error> {
        let mut result = BTreeMap::new();
        for (index, field) in self.fields.iter().enumerate() {
            let answer = answers
                .get(&index.to_string())
                .ok_or_else(|| invalid("An Antigravity question was not answered"))?;
            if let Some(skip) = field.choices.iter().find(|choice| choice.value.is_empty()) {
                if answer.as_str() == Some(skip.label.as_str())
                    || answer.as_array().is_some_and(|values| {
                        values.len() == 1 && values[0].as_str() == Some(skip.label.as_str())
                    })
                {
                    continue;
                }
                if answer.as_array().is_some_and(|values| {
                    values
                        .iter()
                        .any(|value| value.as_str() == Some(skip.label.as_str()))
                }) {
                    return Err(invalid("Skip cannot be combined with Antigravity choices"));
                }
            }
            let answer = field.answer(answer).ok_or_else(|| {
                invalid("Answer does not match an offered Antigravity choice or form constraint")
            })?;
            result.insert(field.key.clone(), answer);
        }
        Ok(result)
    }
}

fn titled_choices(options: &[EnumOption]) -> Vec<Choice> {
    options
        .iter()
        .map(|option| Choice::new(option.title.clone(), option.value.clone()))
        .collect()
}

fn untitled_choices(options: &[String]) -> Vec<Choice> {
    options
        .iter()
        .map(|option| Choice::new(option.clone(), option.clone()))
        .collect()
}

fn invalid(message: &str) -> Error {
    Error::invalid_params().data(message)
}

pub(in super::super) struct ActiveQuestions<'a> {
    routes: &'a DashMap<String, QuestionRoute>,
    remote_session: String,
}

impl<'a> ActiveQuestions<'a> {
    pub(in super::super) fn attach(
        routes: &'a DashMap<String, QuestionRoute>,
        remote_session: String,
        session_id: &str,
        turn_id: &str,
        stop: watch::Receiver<()>,
    ) -> (Self, mpsc::UnboundedReceiver<QuestionEvent>) {
        let (events, receiver) = mpsc::unbounded_channel();
        routes.insert(
            remote_session.clone(),
            QuestionRoute {
                events,
                stop,
                session_id: session_id.to_owned(),
                turn_id: turn_id.to_owned(),
            },
        );
        (
            Self {
                routes,
                remote_session,
            },
            receiver,
        )
    }
}

impl Drop for ActiveQuestions<'_> {
    fn drop(&mut self) {
        self.routes.remove(&self.remote_session);
    }
}

#[derive(Clone)]
pub(in super::super) struct QuestionRoute {
    events: mpsc::UnboundedSender<QuestionEvent>,
    stop: watch::Receiver<()>,
    session_id: String,
    turn_id: String,
}

pub(in super::super) enum QuestionEvent {
    Open {
        identity: ToolEventIdentity,
        params: Value,
        ready: oneshot::Sender<()>,
    },
    Settled(ToolEventData),
}

pub(in super::super) async fn ask(
    routes: &DashMap<String, QuestionRoute>,
    remote_session: &str,
    question: Question,
    timeout: Duration,
) -> Result<Option<BTreeMap<String, ElicitationContentValue>>, Error> {
    let Some(route) = routes.get(remote_session).map(|route| route.clone()) else {
        return Err(invalid("Antigravity requires explicit user input. Open this session on an interactive Flint surface."));
    };
    let QuestionRoute {
        events,
        mut stop,
        session_id,
        turn_id,
    } = route;
    let tool_id = format!("acp_question_{}", uuid::Uuid::new_v4());
    let identity = ToolEventIdentity::direct(tool_id.clone(), "AskUserQuestion");
    let params = question.payload();
    let (tx, rx) = oneshot::channel();
    let registration = get_user_input_manager().register_question(
        PendingUserQuestion::new(
            tool_id.clone(),
            session_id.clone(),
            Some(turn_id),
            None,
            params.clone(),
        ),
        tx,
    );
    let (ready, published) = oneshot::channel();
    if events
        .send(QuestionEvent::Open {
            identity: identity.clone(),
            params: params.clone(),
            ready,
        })
        .is_err()
    {
        return Ok(None);
    }
    let wait = async {
        published.await.ok()?;
        if let Err(error) = emit_global_event(BackendEvent::ToolAwaitingUserInput {
            tool_id,
            session_id,
            questions: params,
        })
        .await
        {
            log::warn!("Failed to emit Antigravity user-question notification: {error}");
        }
        match wait_for_user_question_response(&registration, rx, timeout).await {
            UserQuestionWaitOutcome::Answered(response) => Some(response.answers),
            _ => None,
        }
    };
    let answer = tokio::select! {
        biased;
        _ = stop.changed() => None,
        _ = events.closed() => None,
        answer = wait => answer,
    };
    let result = answer
        .as_ref()
        .map(|answer| question.answers(answer))
        .transpose();
    let event = match (&result, answer) {
        (Ok(Some(_)), Some(answers)) => ToolEventData::Completed {
            identity,
            result: json!({ "status": "answered", "answers": answers }),
            result_for_assistant: None,
            image_attachments: None,
            duration_ms: 0,
            queue_wait_ms: None,
            preflight_ms: None,
            confirmation_wait_ms: None,
            execution_ms: None,
        },
        (Err(error), _) => ToolEventData::Failed {
            identity,
            error: error.to_string(),
            error_detail: None,
            duration_ms: None,
            queue_wait_ms: None,
            preflight_ms: None,
            confirmation_wait_ms: None,
            execution_ms: None,
        },
        _ => ToolEventData::Rejected { identity },
    };
    let _ = events.send(QuestionEvent::Settled(event));
    result
}

#[cfg(test)]
#[path = "question_tests.rs"]
mod tests;

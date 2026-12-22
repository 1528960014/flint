use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use agent_client_protocol::schema::{
    CancelNotification, ClientRequest, ContentBlock, ErrorCode, ExtRequest, PromptRequest,
    PromptResponse, Usage,
};
use agent_client_protocol::{ActiveSession, Agent, ConnectionTo, Error, SessionMessage};
use futures::FutureExt;
use openbitfun_core::util::errors::{OpenBitFunError, OpenBitFunResult};
use serde_json::Value;
use tokio::sync::watch;

use super::execution::AcpExecutions;
use super::manager::protocol_error;

const STEERING_METHOD: &str = "_session/steering";
const STEERING_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy)]
pub(super) enum Steering {
    Extension,
    Prompt,
}

impl Steering {
    #[cfg(test)]
    pub(super) async fn send(
        self,
        executions: &AcpExecutions,
        session: &str,
        handle: &AcpCancelHandle,
        text: &str,
    ) -> OpenBitFunResult<bool> {
        let prompt = vec![ContentBlock::from(text.to_owned())];
        self.send_prompt(executions, session, handle, prompt).await
    }

    pub(super) async fn send_prompt(
        self,
        executions: &AcpExecutions,
        session: &str,
        handle: &AcpCancelHandle,
        prompt: Vec<ContentBlock>,
    ) -> OpenBitFunResult<bool> {
        if prompt.is_empty() {
            return Err(OpenBitFunError::validation(
                "Steering prompt requires text or an attachment".to_string(),
            ));
        }
        let request = match self {
            Self::Extension => {
                let params = serde_json::value::to_raw_value(&serde_json::json!({
                    "sessionId": handle.session_id,
                    "prompt": prompt,
                    "_meta": {"steering": {"idleBehavior": "promptRequired"}},
                }))
                .map_err(protocol_error)?;
                ClientRequest::ExtMethodRequest(ExtRequest::new(STEERING_METHOD, params.into()))
            }
            Self::Prompt => {
                ClientRequest::PromptRequest(PromptRequest::new(handle.session_id.clone(), prompt))
            }
        };
        let Some(response) = executions.steer_prompt(session, || {
            handle.connection.send_request(request).block_task()
        }) else {
            return Ok(false);
        };
        let value = match tokio::time::timeout(STEERING_TIMEOUT, response).await {
            Ok(Ok(value)) => value,
            Ok(Err(error)) if error.code == ErrorCode::MethodNotFound => return Ok(false),
            Ok(Err(error)) => return Err(protocol_error(error)),
            Err(_) => return Err(OpenBitFunError::OutcomeUnknown(
                "The ACP agent did not confirm steering; check the active turn before resending."
                    .into(),
            )),
        };
        match self {
            Self::Prompt => Ok(true),
            Self::Extension => match value["outcome"].as_str() {
                Some("injected" | "startedNewTurn") => Ok(true),
                Some("promptRequired") => Ok(false),
                _ => Err(OpenBitFunError::OutcomeUnknown(
                    "The ACP agent returned an unrecognized steering receipt.".into(),
                )),
            },
        }
    }
}

/// Terminal prompt receipt. UsageUpdate.used/size are context-window snapshots,
/// not input/output counters; those notifications never enter this type.
pub struct AcpPromptUsage {
    pub usage: Usage,
    /// Model identity explicitly reported by a Flint ACP producer, if any.
    pub model: Option<String>,
}

tokio::task_local! {
    static PROMPT_USAGE: std::cell::Cell<Option<AcpPromptUsage>>;
}

/// Scope the optional receipt to the future that owns this prompt's response,
/// not to a global session map, replay stream, or another concurrent turn.
/// Hosts using the original stream API need not subscribe.
pub async fn capture_prompt_usage<F: Future>(prompt: F) -> (F::Output, Option<AcpPromptUsage>) {
    PROMPT_USAGE
        .scope(std::cell::Cell::new(None), async move {
            let result = prompt.await;
            (result, PROMPT_USAGE.with(std::cell::Cell::take))
        })
        .await
}

const PROMPT_CANCEL_GRACE: Duration = Duration::from_secs(5);

#[derive(Clone)]
pub(super) struct AcpCancelHandle {
    pub(super) session_id: String,
    pub(super) connection: ConnectionTo<Agent>,
    stop_requested: watch::Sender<()>,
}

impl AcpCancelHandle {
    pub(super) fn new(
        active: &ActiveSession<'_, Agent>,
        stop_requested: watch::Sender<()>,
    ) -> Self {
        Self {
            session_id: active.session_id().to_string(),
            connection: active.connection(),
            stop_requested,
        }
    }

    pub(super) fn cancel(&self) -> OpenBitFunResult<()> {
        let sent = self
            .connection
            .send_notification(CancelNotification::new(self.session_id.clone()));
        // The prompt owns recovery even if writing the notification failed.
        if self.stop_requested.send(()).is_err() {
            sent.map_err(protocol_error)?;
        }
        Ok(())
    }
}

#[derive(Debug)]
pub(super) enum PromptError {
    Protocol(Error),
    OutcomeUnknown(&'static str),
}

impl From<PromptError> for OpenBitFunError {
    fn from(error: PromptError) -> Self {
        match error {
            PromptError::Protocol(error) => protocol_error(error),
            PromptError::OutcomeUnknown(reason) => Self::OutcomeUnknown(reason.into()),
        }
    }
}

/// Own the prompt response separately from the session notification queue.
/// ACP 0.12's ActiveSession::send_prompt only queues successful stop reasons;
/// its error callback terminates the connection without waking read_update.
pub(super) struct AcpPrompt {
    response: Pin<Box<dyn Future<Output = Result<PromptResponse, Error>> + Send>>,
    cancel_deadline: Pin<Box<dyn Future<Output = ()> + Send>>,
    deadline: Option<tokio::time::Instant>,
}

impl AcpPrompt {
    pub(super) fn start(
        active: &ActiveSession<'_, Agent>,
        prompt: Vec<ContentBlock>,
        message_id: Option<String>,
        deadline: Option<tokio::time::Instant>,
        mut stop_requested: watch::Receiver<()>,
    ) -> Self {
        let mut request = PromptRequest::new(active.session_id().clone(), prompt);
        request.message_id = message_id;
        let response = active.connection().send_request(request).block_task();
        Self {
            deadline,
            response: Box::pin(response),
            cancel_deadline: Box::pin(async move {
                if stop_requested.changed().await.is_ok() {
                    tokio::time::sleep(PROMPT_CANCEL_GRACE).await;
                } else {
                    std::future::pending::<()>().await;
                }
            }),
        }
    }

    pub(super) async fn read_update(
        &mut self,
        active: &mut ActiveSession<'_, Agent>,
    ) -> Result<SessionMessage, PromptError> {
        let timeout = async {
            if let Some(deadline) = self.deadline {
                tokio::time::sleep_until(deadline).await;
            } else {
                std::future::pending::<()>().await;
            }
        };
        let response = tokio::select! {
            biased;
            () = &mut self.cancel_deadline => {
                // Prefer a real terminal result if it arrived at the deadline.
                self.response.as_mut().now_or_never().ok_or_else(|| PromptError::OutcomeUnknown(
                    "The ACP agent did not confirm the stop. Check the previous turn's work before sending it again."
                ))?
            }
            // Deliver queued partial output before the terminal response.
            update = active.read_update() => match update {
                Ok(update) => return Ok(update),
                Err(_) => self.response.as_mut().now_or_never().ok_or_else(|| PromptError::OutcomeUnknown(
                    "The ACP connection closed before the agent confirmed the turn outcome."
                ))?,
            },
            response = &mut self.response => response,
            () = timeout => return Err(PromptError::OutcomeUnknown(
                "The ACP prompt timed out before the agent confirmed the turn outcome."
            )),
        }.map_err(|error| {
            // The SDK distinguishes a dropped response channel from an agent's JSON-RPC error.
            if error.data.as_ref().and_then(Value::as_str).is_some_and(|detail| detail.starts_with("response to `session/prompt` never received:")) {
                PromptError::OutcomeUnknown("The ACP connection closed before the agent confirmed the turn outcome.")
            } else {
                PromptError::Protocol(error)
            }
        })?;
        if let Some(usage) = response.usage {
            let model = response.meta.as_ref().and_then(|m| m.get("flint.dev/usageModel")).and_then(Value::as_str).map(str::to_owned);
            let _ = PROMPT_USAGE.try_with(|slot| slot.set(Some(AcpPromptUsage { usage, model })));
        }
        Ok(SessionMessage::StopReason(response.stop_reason))
    }
}

#[cfg(test)]
#[path = "prompt/tests.rs"]
pub(super) mod tests;

#[cfg(test)]
mod token_usage_tests {
    use super::*;
    use serde_json::json;
    use tests::Harness;

    #[tokio::test]
    async fn token_usage_capture_ignores_context_updates_and_returns_one_terminal_receipt() {
        let mut h = Harness::new().await;
        let mut p = AcpPrompt::start(
            &h.active,
            vec!["hello".into()],
            None,
            None,
            watch::channel(()).1,
        );
        let request = h.request().await;
        for used in [2000, 3000, 1800] {
            h.send(json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"test-session","update":{"sessionUpdate":"usage_update","used":used,"size":65536}}})).await;
        }
        h.send(json!({"jsonrpc":"2.0","id":request["id"],"result":{"stopReason":"end_turn","usage":{"inputTokens":30,"outputTokens":10,"totalTokens":40,"cachedReadTokens":8}}})).await;
        let (_, receipt) = capture_prompt_usage(async {
            loop {
                if matches!(
                    p.read_update(&mut h.active).await.unwrap(),
                    SessionMessage::StopReason(_)
                ) {
                    break;
                }
            }
        })
        .await;
        let usage = receipt.unwrap().usage;
        assert_eq!(
            (
                usage.input_tokens,
                usage.output_tokens,
                usage.cached_read_tokens
            ),
            (30, 10, Some(8))
        );
        let (_, absent) = capture_prompt_usage(async {}).await;
        assert!(absent.is_none());
    }
}

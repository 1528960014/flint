use std::time::Duration;

use agent_client_protocol::schema::{CancelNotification, NewSessionResponse, StopReason};
use agent_client_protocol::{ActiveSession, Agent, ByteStreams, Client, Error, SessionMessage};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, ReadHalf, WriteHalf};
use tokio::sync::{oneshot, watch};
use tokio::task::JoinHandle;
use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};

use super::super::transport::{handle_transport_closed, AcpTransport};
use super::{AcpCancelHandle, AcpExecutions, AcpPrompt, PromptError, Steering};

const DEADLINE: Duration = Duration::from_secs(2);

pub(in crate::client) struct Harness {
    stop_requested: watch::Sender<()>,
    pub(in crate::client) active: ActiveSession<'static, Agent>,
    reader: BufReader<ReadHalf<DuplexStream>>,
    writer: WriteHalf<DuplexStream>,
    connection_task: JoinHandle<Result<(), Error>>,
}

impl Harness {
    pub(in crate::client) async fn new() -> Self {
        Self::with_activity(Default::default()).await
    }

    pub(in crate::client) async fn with_activity(
        activity: std::sync::Arc<crate::client::manager::activity::ConnectionActivity>,
    ) -> Self {
        let (client, agent) = tokio::io::duplex(16 * 1024);
        let (client_reader, client_writer) = tokio::io::split(client);
        let (agent_reader, agent_writer) = tokio::io::split(agent);
        let transport = AcpTransport::new(ByteStreams::new(
            client_writer.compat_write(),
            client_reader.compat(),
        ))
        .with_activity(activity);
        let (ready_tx, ready_rx) = oneshot::channel();
        let connection_task = tokio::spawn(async move {
            Client
                .builder()
                .on_receive_notification(
                    handle_transport_closed,
                    agent_client_protocol::on_receive_notification!(),
                )
                .connect_with(transport, async move |cx| {
                    let active =
                        cx.attach_session(NewSessionResponse::new("test-session"), vec![])?;
                    ready_tx.send(active).map_err(|_| Error::internal_error())?;
                    std::future::pending::<Result<(), Error>>().await
                })
                .await
        });
        let active = tokio::time::timeout(DEADLINE, ready_rx)
            .await
            .expect("connection should start")
            .expect("connection should publish a session");
        Self {
            stop_requested: watch::channel(()).0,
            active,
            reader: BufReader::new(agent_reader),
            writer: agent_writer,
            connection_task,
        }
    }

    pub(in crate::client) async fn request(&mut self) -> Value {
        let mut line = String::new();
        tokio::time::timeout(DEADLINE, self.reader.read_line(&mut line))
            .await
            .expect("request should reach agent")
            .expect("agent input should remain open");
        serde_json::from_str(&line).expect("valid ACP JSON-RPC request")
    }

    pub(in crate::client) async fn send(&mut self, message: Value) {
        let mut bytes = serde_json::to_vec(&message).unwrap();
        bytes.push(b'\n');
        self.writer.write_all(&bytes).await.unwrap();
    }

    fn prompt(&self, input: &str) -> AcpPrompt {
        AcpPrompt::start(
            &self.active,
            vec![input.into()],
            None,
            None,
            self.stop_requested.subscribe(),
        )
    }

    pub(in crate::client) async fn reply(&mut self, method: &str, mut response: Value) -> Value {
        let request = self.request().await;
        assert_eq!(request["method"], method);
        response["jsonrpc"] = json!("2.0");
        response["id"] = request["id"].clone();
        self.send(response).await;
        request["params"].clone()
    }

    pub(in crate::client) async fn finish_with_text(
        &mut self,
        text: &str,
        stop_reason: &str,
    ) -> Value {
        let request = self.request().await;
        assert_eq!(request["method"], "session/prompt");
        self.send(json!({
            "jsonrpc": "2.0", "method": "session/update",
            "params": {"sessionId": request["params"]["sessionId"], "update": {
                "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}
            }}
        }))
        .await;
        self.send(json!({
            "jsonrpc": "2.0", "id": request["id"], "result": {"stopReason": stop_reason}
        }))
        .await;
        request["params"].clone()
    }

    async fn next(&mut self, prompt: &mut AcpPrompt) -> Result<SessionMessage, PromptError> {
        tokio::time::timeout(DEADLINE, prompt.read_update(&mut self.active))
            .await
            .expect("prompt must settle without relying on a user-supplied timeout")
    }
}

#[tokio::test]
async fn sends_steering_over_the_active_session_without_ending_the_original_prompt() {
    for (protocol, method, result, accepted) in [
        (
            Steering::Extension,
            "_session/steering",
            json!({"outcome": "injected"}),
            true,
        ),
        (
            Steering::Extension,
            "_session/steering",
            json!({"outcome": "promptRequired"}),
            false,
        ),
        (
            Steering::Prompt,
            "session/prompt",
            json!({"stopReason": "end_turn"}),
            true,
        ),
    ] {
        let mut harness = Harness::new().await;
        let handle = AcpCancelHandle::new(&harness.active, harness.stop_requested.clone());
        let executions = AcpExecutions::default();
        executions
            .configure_journal(std::sync::Arc::new(
                super::super::execution::tests::Journal::default(),
            ))
            .unwrap();
        executions
            .admit("session", "turn", "agent", "initial", "initial", None)
            .unwrap();
        assert!(!protocol
            .send(&executions, "session", &handle, "before submission")
            .await
            .unwrap());
        let mut original = executions
            .submit_prompt("session", Some("turn"), |_| harness.prompt("initial"))
            .unwrap();
        let request = harness.request().await;
        assert_eq!(request["method"], "session/prompt");

        let (receipt, params) = tokio::join!(
            protocol.send(&executions, "session", &handle, "change direction"),
            harness.reply(method, json!({"result": result})),
        );
        assert_eq!(params["sessionId"], request["params"]["sessionId"]);
        assert_eq!(
            params["prompt"],
            json!([{"type": "text", "text": "change direction"}])
        );
        if matches!(protocol, Steering::Extension) {
            assert_eq!(
                params["_meta"]["steering"]["idleBehavior"],
                "promptRequired"
            );
        }
        assert_eq!(receipt.unwrap(), accepted);

        harness
            .send(json!({"jsonrpc":"2.0", "id":request["id"], "result":{"stopReason":"end_turn"}}))
            .await;
        assert!(matches!(
            harness.next(&mut original).await,
            Ok(SessionMessage::StopReason(StopReason::EndTurn))
        ));
        executions.settle_prompt("session");
        assert!(!protocol
            .send(&executions, "session", &handle, "after settlement")
            .await
            .unwrap());
    }
}

#[tokio::test]
async fn steering_send_prompt_forwards_multimodal_image_blocks() {
    for (protocol, method, result) in [
        (
            Steering::Extension,
            "_session/steering",
            json!({"outcome": "injected"}),
        ),
        (
            Steering::Prompt,
            "session/prompt",
            json!({"stopReason": "end_turn"}),
        ),
    ] {
        let mut harness = Harness::new().await;
        let handle = AcpCancelHandle::new(&harness.active, harness.stop_requested.clone());
        let executions = AcpExecutions::default();
        executions
            .configure_journal(std::sync::Arc::new(
                super::super::execution::tests::Journal::default(),
            ))
            .unwrap();
        executions
            .admit("session", "turn", "agent", "initial", "initial", None)
            .unwrap();
        let mut original = executions
            .submit_prompt("session", Some("turn"), |_| harness.prompt("initial"))
            .unwrap();
        let request = harness.request().await;

        let expected_blocks = json!([
            {"type": "text", "text": "look at this screenshot"},
            {"type": "image", "mimeType": "image/png", "data": "aW1hZ2U="}
        ]);
        let blocks = serde_json::from_value(expected_blocks.clone()).unwrap();

        let (receipt, params) = tokio::join!(
            protocol.send_prompt(&executions, "session", &handle, blocks),
            harness.reply(method, json!({"result": result})),
        );
        assert!(receipt.unwrap());
        assert_eq!(params["prompt"], expected_blocks);

        harness
            .send(json!({"jsonrpc":"2.0", "id":request["id"], "result":{"stopReason":"end_turn"}}))
            .await;
        assert!(matches!(
            harness.next(&mut original).await,
            Ok(SessionMessage::StopReason(StopReason::EndTurn))
        ));
    }
}

#[tokio::test]
async fn forwards_image_audio_pdf_and_file_reference_blocks_to_the_agent() {
    let mut harness = Harness::new().await;
    let blocks = json!([
        {"type":"text", "text":"Compare the attachments"},
        {"type":"image", "mimeType":"image/png", "data":"aW1hZ2U="},
        {"type":"audio", "mimeType":"audio/wav", "data":"YXVkaW8="},
        {"type":"resource", "resource":{"uri":"file:///repo/report.pdf", "mimeType":"application/pdf", "blob":"cGRm"}},
        {"type":"resource_link", "uri":"file:///repo/main.rs", "name":"main.rs", "mimeType":"text/x-rust"}
    ]);
    let content = serde_json::from_value(blocks.clone()).unwrap();
    let mut prompt = AcpPrompt::start(
        &harness.active,
        content,
        None,
        None,
        harness.stop_requested.subscribe(),
    );
    let request = harness.finish_with_text("done", "end_turn").await;
    assert_eq!(request["prompt"], blocks);
    assert!(matches!(
        harness.next(&mut prompt).await,
        Ok(SessionMessage::SessionMessage(_))
    ));
    assert!(matches!(
        harness.next(&mut prompt).await,
        Ok(SessionMessage::StopReason(StopReason::EndTurn))
    ));
}

fn protocol_failure(error: PromptError) -> Error {
    match error {
        PromptError::Protocol(error) => error,
        other => panic!("expected an agent protocol error, got {other:?}"),
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        self.connection_task.abort();
    }
}

#[tokio::test]
async fn prompt_error_is_reported_and_the_same_session_can_retry() {
    let mut harness = Harness::new().await;
    let mut prompt = harness.prompt("offline request");
    let request = harness.request().await;
    assert_eq!(request["method"], "session/prompt");
    assert_eq!(request["params"]["sessionId"], "test-session");
    assert_eq!(request["params"]["prompt"][0]["text"], "offline request");
    harness
        .send(json!({
            "jsonrpc": "2.0",
            "id": request["id"],
            "error": {
                "code": -32603,
                "message": "Network connection failed",
                "data": { "code": "ENETUNREACH" }
            }
        }))
        .await;
    let error = protocol_failure(harness.next(&mut prompt).await.unwrap_err());
    assert_eq!(error.message, "Network connection failed");
    assert_eq!(error.data.unwrap()["code"], "ENETUNREACH");
    assert!(!harness.connection_task.is_finished());

    let mut retry = harness.prompt("retry after reconnect");
    let request = harness.request().await;
    harness
        .send(json!({
            "jsonrpc": "2.0",
            "id": request["id"],
            "result": { "stopReason": "end_turn" }
        }))
        .await;
    assert!(matches!(
        harness.next(&mut retry).await.unwrap(),
        SessionMessage::StopReason(StopReason::EndTurn)
    ));
}

#[tokio::test]
async fn partial_output_is_preserved_before_a_prompt_error() {
    let mut harness = Harness::new().await;
    let mut prompt = harness.prompt("request");
    let request = harness.request().await;
    harness
        .send(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "test-session",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": "partial output" }
                }
            }
        }))
        .await;
    harness
        .send(json!({
            "jsonrpc": "2.0",
            "id": request["id"],
            "error": { "code": -32603, "message": "Connection reset" }
        }))
        .await;
    assert!(matches!(
        harness.next(&mut prompt).await.unwrap(),
        SessionMessage::SessionMessage(_)
    ));
    assert_eq!(
        protocol_failure(harness.next(&mut prompt).await.unwrap_err()).message,
        "Connection reset"
    );
}

#[tokio::test]
async fn cancellation_still_returns_the_agent_stop_reason() {
    let mut harness = Harness::new().await;
    let mut prompt = harness.prompt("request");
    let request = harness.request().await;
    harness
        .active
        .connection()
        .send_notification(CancelNotification::new(harness.active.session_id().clone()))
        .unwrap();
    assert_eq!(harness.request().await["method"], "session/cancel");
    harness
        .send(json!({
            "jsonrpc": "2.0",
            "id": request["id"],
            "result": { "stopReason": "cancelled" }
        }))
        .await;
    assert!(matches!(
        harness.next(&mut prompt).await.unwrap(),
        SessionMessage::StopReason(StopReason::Cancelled)
    ));
}

#[tokio::test]
async fn agent_output_eof_fails_a_pending_prompt_even_if_its_input_is_open() {
    let mut harness = Harness::new().await;
    let mut prompt = harness.prompt("request");
    let _ = harness.request().await;
    harness.writer.shutdown().await.unwrap();
    assert!(harness.next(&mut prompt).await.is_err());
}

#[tokio::test]
async fn stopping_the_connection_wakes_a_pending_prompt() {
    let mut harness = Harness::new().await;
    let mut prompt = harness.prompt("request");
    let _ = harness.request().await;
    harness.connection_task.abort();
    assert!(harness.next(&mut prompt).await.is_err());
}

#[tokio::test]
async fn a_final_response_is_preserved_when_the_agent_immediately_closes_output() {
    let mut harness = Harness::new().await;
    let mut prompt = harness.prompt("request");
    let request = harness.request().await;
    harness
        .send(json!({
            "jsonrpc": "2.0",
            "id": request["id"],
            "result": { "stopReason": "end_turn" }
        }))
        .await;
    harness.writer.shutdown().await.unwrap();
    assert!(matches!(
        harness.next(&mut prompt).await.unwrap(),
        SessionMessage::StopReason(StopReason::EndTurn)
    ));
}

#[tokio::test]
async fn an_error_response_is_preserved_when_the_agent_immediately_closes_output() {
    let mut harness = Harness::new().await;
    let mut prompt = harness.prompt("request");
    let request = harness.request().await;
    harness
        .send(json!({
            "jsonrpc": "2.0",
            "id": request["id"],
            "error": { "code": -32603, "message": "Network connection failed" }
        }))
        .await;
    harness.writer.shutdown().await.unwrap();
    assert_eq!(
        protocol_failure(harness.next(&mut prompt).await.unwrap_err()).message,
        "Network connection failed"
    );
}

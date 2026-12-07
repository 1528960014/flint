use std::collections::HashMap;
use std::sync::Arc;

use openbitfun_core::service::host_bridges::ImageContextData;
use openbitfun_core::flint_orchestration::TurnQueueManager;
use openbitfun_runtime_ports::{
    AgentSessionWorkspaceBinding, AgentSessionWorkspaceRequest, DialogQueueAction,
    DialogQueueMessage, DialogQueueRequest, DialogQueueSnapshot, DialogQueueStatus,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};
use tokio::sync::Mutex;

use crate::api::acp_client_api::{
    inline_acp_images, start_acp_dialog_turn, StartAcpDialogTurnRequest,
};
use crate::api::agentic_api::{desktop_image_attachment, resolve_missing_image_payloads};
use crate::api::AppState;
use crate::runtime::{DesktopRuntimeContext, DesktopSessionScopeRequest};

const UPDATED: &str = "flint://turn-queue-updated";
const ACP_BUSY: &str = "ACP session is still executing its previous turn";

#[derive(Debug, Default)]
pub(crate) struct TurnState {
    acp: Mutex<TurnQueueManager<Prompt>>,
    native: Mutex<HashMap<String, Prompt>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Mode {
    Steer,
    Queue,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Pending,
    Injected,
    Dispatched,
    Cancelled,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Prompt {
    pub(super) id: String,
    session_id: String,
    content: String,
    mode: Mode,
    created_at: String,
    status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    origin: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(serialize_with = "serialize_composer_draft")]
    composer_draft: Option<Arc<Value>>,
    #[serde(skip)]
    acp_images: Arc<[ImageContextData]>,
}

fn serialize_composer_draft<S: serde::Serializer>(
    draft: &Option<Arc<Value>>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    draft.as_deref().serialize(serializer)
}

/// Ensures every persisted/emitted `composerDraft` is either omitted or an
/// object containing valid `contexts` (array) and `pendingLargePastes` (object)
/// fields so frontend renderers never crash on partial backend payloads.
fn normalize_composer_draft(draft: Option<Value>) -> Option<Value> {
    let Value::Object(mut map) = draft? else {
        return None;
    };
    if !map.get("contexts").is_some_and(Value::is_array) {
        map.insert("contexts".into(), Value::Array(Vec::new()));
    }
    if !map.get("pendingLargePastes").is_some_and(Value::is_object) {
        map.insert(
            "pendingLargePastes".into(),
            Value::Object(serde_json::Map::new()),
        );
    }
    Some(Value::Object(map))
}

impl Prompt {
    pub(super) fn was_dispatched(&self) -> bool {
        self.status == Status::Dispatched
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Submit {
    session_id: String,
    content: String,
    mode: Mode,
    #[serde(default)]
    image_contexts: Vec<ImageContextData>,
    #[serde(default)]
    composer_draft: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub(super) message_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetMode {
    message_id: String,
    mode: Mode,
    /// Additive: stop the active turn instead of injecting steering input.
    #[serde(default)]
    interrupt_active: bool,
}

#[tauri::command]
pub async fn flint_turn_enqueue_or_steer(
    app: AppHandle,
    request: Submit,
) -> Result<Prompt, String> {
    submit(
        &app,
        request.session_id,
        request.content,
        request.mode,
        request.image_contexts,
        None,
        request.composer_draft,
    )
    .await
}

#[tauri::command]
pub async fn flint_turn_queue_list(
    app: AppHandle,
    request: Session,
) -> Result<Vec<Prompt>, String> {
    let state = app.state::<TurnState>();
    let agent = match session_route(&app, &request.session_id).await {
        Ok((agent, _)) => agent,
        Err(err) if err == "Session workspace is unavailable" => {
            return Ok(state
                .acp
                .lock()
                .await
                .list(&request.session_id)
                .cloned()
                .collect());
        }
        Err(err) => return Err(err),
    };
    if agent.starts_with("acp:") {
        return Ok(state
            .acp
            .lock()
            .await
            .list(&request.session_id)
            .cloned()
            .collect());
    }
    let snapshot = native_queue(&app, &request.session_id, None, DialogQueueAction::List).await?;
    let native = state.native.lock().await;
    Ok(native_pending(&native, &snapshot))
}

#[tauri::command]
pub async fn flint_turn_queue_cancel(app: AppHandle, request: Target) -> Result<bool, String> {
    let state = app.state::<TurnState>();
    let mut acp = state.acp.lock().await;
    if let Some(session) = acp
        .session_of(|entry| entry.id == request.message_id)
        .map(str::to_owned)
    {
        let mut prompt = acp
            .take(&session, |entry| entry.id == request.message_id)
            .expect("matched queue entry");
        prompt.status = Status::Cancelled;
        publish(&app, acp.list(&session).cloned(), Some(prompt)).await;
        return Ok(true);
    }
    drop(acp);
    let mut native = state.native.lock().await;
    let Some(mut prompt) = native.get(&request.message_id).cloned() else {
        return Ok(false);
    };
    let before = native_queue(&app, &prompt.session_id, None, DialogQueueAction::List).await?;
    if !before.items.iter().any(|item| {
        item.turn_id == prompt.id
            && matches!(
                item.status,
                DialogQueueStatus::Queued | DialogQueueStatus::Blocked
            )
    }) {
        return Ok(false);
    }
    let after = native_queue(
        &app,
        &prompt.session_id,
        Some(before.queue_epoch),
        DialogQueueAction::Cancel {
            turn_id: prompt.id.clone(),
            operation_id: uuid::Uuid::new_v4().to_string(),
        },
    )
    .await?;
    prompt.status = Status::Cancelled;
    native.remove(&prompt.id);
    let pending = native_pending(&native, &after);
    publish(&app, pending, Some(prompt)).await;
    Ok(true)
}

#[tauri::command]
pub async fn flint_turn_queue_set_mode(
    app: AppHandle,
    request: SetMode,
) -> Result<Option<Prompt>, String> {
    let state = app.state::<TurnState>();
    let mut acp = state.acp.lock().await;
    if let Some(session) = acp
        .session_of(|entry| entry.id == request.message_id)
        .map(str::to_owned)
    {
        if request.interrupt_active {
            let (agent, binding) = session_route(&app, &session).await?;
            let client = agent
                .strip_prefix("acp:")
                .ok_or("Session no longer uses ACP")?;
            let mut prompt = acp
                .take(&session, |entry| entry.id == request.message_id)
                .expect("matched queue entry");
            // Dispatch as the next ordinary turn, not as steering input.
            prompt.mode = Mode::Queue;
            acp.enqueue(session.clone(), prompt.clone(), true);
            let receipt = match drain_acp(&app, &mut acp, &session, client, &binding).await {
                Ok(receipt) => receipt,
                Err(error) => {
                    publish(&app, acp.list(&session).cloned(), None).await;
                    return Err(error);
                }
            };
            if receipt.is_none() {
                if let Err(error) = interrupt_for_steer(&app, client, &binding, &session).await {
                    publish(&app, acp.list(&session).cloned(), None).await;
                    return Err(error);
                }
            }
            if let Some(dispatched) = receipt.as_ref().filter(|receipt| receipt.id == prompt.id) {
                prompt = dispatched.clone();
            }
            publish(&app, acp.list(&session).cloned(), receipt).await;
            return Ok(Some(prompt));
        }
        let entry = acp
            .list(&session)
            .find(|entry| entry.id == request.message_id)
            .expect("matched queue entry");
        let route = if request.mode == Mode::Steer {
            let (agent, binding) = session_route(&app, &session).await?;
            let client = agent
                .strip_prefix("acp:")
                .ok_or("Session no longer uses ACP")?;
            if steer_acp(&app, client, &binding, entry).await? {
                let mut prompt = acp
                    .take(&session, |entry| entry.id == request.message_id)
                    .expect("matched queue entry");
                prompt.mode = Mode::Steer;
                prompt.status = Status::Injected;
                publish(&app, acp.list(&session).cloned(), Some(prompt.clone())).await;
                return Ok(Some(prompt));
            }
            Some((agent, binding))
        } else {
            if entry.mode == request.mode {
                return Ok(Some(entry.clone()));
            }
            None
        };
        let mut prompt = acp
            .take(&session, |entry| entry.id == request.message_id)
            .expect("matched queue entry");
        prompt.mode = request.mode;
        acp.enqueue(session.clone(), prompt.clone(), prompt.mode == Mode::Steer);
        let receipt = if let Some((agent, binding)) = route {
            let client = agent.strip_prefix("acp:").expect("validated ACP route");
            match drain_acp(&app, &mut acp, &session, client, &binding).await {
                Ok(Some(receipt)) => Some(receipt),
                Ok(None) => {
                    if let Err(error) = interrupt_for_steer(&app, client, &binding, &session).await
                    {
                        publish(&app, acp.list(&session).cloned(), None).await;
                        return Err(error);
                    }
                    None
                }
                Err(error) => {
                    publish(&app, acp.list(&session).cloned(), None).await;
                    return Err(error);
                }
            }
        } else {
            None
        };
        if let Some(receipt) = receipt.as_ref().filter(|receipt| receipt.id == prompt.id) {
            prompt = receipt.clone();
        }
        publish(&app, acp.list(&session).cloned(), receipt).await;
        return Ok(Some(prompt));
    }
    drop(acp);
    let mut native = state.native.lock().await;
    let Some(mut prompt) = native.get(&request.message_id).cloned() else {
        return Ok(None);
    };
    let snapshot = native_queue(&app, &prompt.session_id, None, DialogQueueAction::List).await?;
    if !snapshot.items.iter().any(|item| item.turn_id == prompt.id) {
        return Ok(None);
    }
    if request.interrupt_active || prompt.mode != request.mode {
        if request.mode != Mode::Steer {
            return Err(
                "A native message already promoted to steering cannot be moved back to the queue"
                    .into(),
            );
        }
        let snapshot = promote(&app, &snapshot, &prompt.id, request.interrupt_active).await?;
        let receipt = snapshot
            .receipt
            .as_ref()
            .ok_or("Missing steering receipt")?;
        prompt.mode = Mode::Steer;
        prompt.status = status(receipt.status);
        if receipt.status.is_pending() {
            native.insert(prompt.id.clone(), prompt.clone());
        } else {
            native.remove(&prompt.id);
        }
        publish(
            &app,
            native_pending(&native, &snapshot),
            (!receipt.status.is_pending()).then(|| prompt.clone()),
        )
        .await;
    }
    Ok(Some(prompt))
}

pub(super) fn persisted_acp_agent(
    metadata: &openbitfun_core::service::session::SessionMetadata,
) -> Result<Option<String>, String> {
    use openbitfun_core::service::session::{SESSION_PROVIDER_ACP, SESSION_PROVIDER_METADATA_KEY};

    if metadata.agent_type.starts_with("acp:") {
        return Ok(Some(metadata.agent_type.clone()));
    }

    // Older previews could restore ACP history into the native coordinator and
    // persist Standard over the mode. The ACP provider binding survives that write.
    let Some(custom) = metadata.custom_metadata.as_ref() else {
        return Ok(None);
    };
    if custom
        .get(SESSION_PROVIDER_METADATA_KEY)
        .and_then(Value::as_str)
        != Some(SESSION_PROVIDER_ACP)
    {
        return Ok(None);
    }
    let client = custom
        .get("acpClientId")
        .and_then(Value::as_str)
        .filter(|id| !id.trim().is_empty())
        .ok_or("Saved ACP session is missing its engine binding")?;
    Ok(Some(format!("acp:{client}")))
}

pub(crate) fn is_remote_workspace_binding(binding: &AgentSessionWorkspaceBinding) -> bool {
    if binding.workspace_kind == Some(openbitfun_core_types::WorkspaceKind::Remote)
        || binding
            .remote_connection_id
            .as_deref()
            .is_some_and(|id| !id.trim().is_empty())
    {
        return true;
    }
    match binding.workspace_kind {
        Some(openbitfun_core_types::WorkspaceKind::Normal)
        | Some(openbitfun_core_types::WorkspaceKind::Assistant) => binding
            .remote_ssh_host
            .as_deref()
            .map(str::trim)
            .is_some_and(|host| {
                !host.is_empty()
                    && !host.eq_ignore_ascii_case(
                        openbitfun_services_core::workspace_identity::LOCAL_WORKSPACE_SSH_HOST,
                    )
            }),
        _ => binding
            .remote_ssh_host
            .as_deref()
            .map(str::trim)
            .is_some_and(|host| !host.is_empty()),
    }
}

pub(super) async fn session_route(
    app: &AppHandle,
    session: &str,
) -> Result<(String, AgentSessionWorkspaceBinding), String> {
    let runtime = super::runtime(app);
    let binding = runtime
        .resolve_session_workspace_binding(AgentSessionWorkspaceRequest {
            session_id: session.into(),
        })
        .await
        .map_err(|e| e.into_message())?
        .ok_or("Session workspace is unavailable")?;
    if is_remote_workspace_binding(&binding) {
        return Err("Flint orchestration is unsupported for remote workspaces".into());
    }
    // Resolve ACP before asking the native runtime to restore anything. A
    // native restore treats the ACP engine and model as unavailable defaults.
    let context = app.state::<DesktopRuntimeContext>();
    let metadata = context
        .session_application()
        .load_session_metadata(
            DesktopSessionScopeRequest {
                workspace_id: binding.workspace_id.clone(),
                workspace_path: binding.workspace_path.clone(),
                remote_connection_id: None,
                remote_ssh_host: None,
            },
            session,
        )
        .await
        .map_err(|error| error.to_string())?;
    if let Some(metadata) = metadata {
        if let Some(agent) = persisted_acp_agent(&metadata)? {
            return Ok((agent, binding));
        }
    }

    let agent = runtime
        .resolve_session_agent_type(session)
        .await
        .map_err(|e| e.into_message())?
        .ok_or("Session agent is unavailable")?;
    Ok((agent, binding))
}

pub(super) async fn submit(
    app: &AppHandle,
    session_id: String,
    content: String,
    mode: Mode,
    image_contexts: Vec<ImageContextData>,
    origin: Option<&'static str>,
    composer_draft: Option<Value>,
) -> Result<Prompt, String> {
    submit_with_id(
        app,
        uuid::Uuid::new_v4().to_string(),
        session_id,
        content,
        mode,
        image_contexts,
        origin,
        composer_draft,
    )
    .await
}

pub(super) async fn submit_with_id(
    app: &AppHandle,
    turn_id: String,
    session_id: String,
    content: String,
    mode: Mode,
    image_contexts: Vec<ImageContextData>,
    origin: Option<&'static str>,
    composer_draft: Option<Value>,
) -> Result<Prompt, String> {
    if content.trim().is_empty() && image_contexts.is_empty() {
        return Err("A prompt requires text or an image attachment".into());
    }
    let mut image_contexts = resolve_missing_image_payloads(image_contexts)?;
    let mut prompt = Prompt {
        id: turn_id,
        session_id,
        content,
        mode,
        created_at: chrono::Utc::now().to_rfc3339(),
        status: Status::Pending,
        origin,
        composer_draft: normalize_composer_draft(composer_draft).map(Arc::new),
        acp_images: Arc::default(),
    };
    let state = app.state::<TurnState>();
    let (agent, binding) = session_route(app, &prompt.session_id).await?;
    if let Some(client) = agent.strip_prefix("acp:") {
        let app_state = app.state::<AppState>();
        inline_acp_images(
            &app_state,
            &mut image_contexts,
            binding.workspace_id.as_deref(),
        )
        .await?;
        prompt.acp_images = image_contexts.into();
        let mut queue = state.acp.lock().await;
        if mode == Mode::Steer && steer_acp(app, client, &binding, &prompt).await? {
            prompt.status = Status::Injected;
            // The same lock orders injection, admission and the completion drain.
            publish(
                app,
                queue.list(&prompt.session_id).cloned(),
                Some(prompt.clone()),
            )
            .await;
            return Ok(prompt);
        }
        queue.enqueue(
            prompt.session_id.clone(),
            prompt.clone(),
            mode == Mode::Steer,
        );
        let receipt = match drain_acp(app, &mut queue, &prompt.session_id, client, &binding).await {
            Ok(receipt) => receipt,
            Err(error) => {
                queue.take(&prompt.session_id, |entry| entry.id == prompt.id);
                return Err(error);
            }
        };
        if mode == Mode::Steer && receipt.is_none() {
            if let Err(error) = interrupt_for_steer(app, client, &binding, &prompt.session_id).await
            {
                queue.take(&prompt.session_id, |entry| entry.id == prompt.id);
                return Err(error);
            }
        }
        if let Some(dispatched) = receipt
            .as_ref()
            .filter(|dispatched| dispatched.id == prompt.id)
        {
            prompt = dispatched.clone();
        }
        publish(app, queue.list(&prompt.session_id).cloned(), receipt).await;
        return Ok(prompt);
    }
    let mut native = state.native.lock().await;
    let before = native_queue(app, &prompt.session_id, None, DialogQueueAction::List).await?;
    let mut after = native_queue(
        app,
        &prompt.session_id,
        Some(before.queue_epoch),
        DialogQueueAction::Submit {
            message: DialogQueueMessage {
                turn_id: prompt.id.clone(),
                content: prompt.content.clone(),
                display_content: prompt
                    .composer_draft
                    .as_ref()
                    .and_then(|draft| draft.get("value"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                agent_type: agent,
                attachments: image_contexts
                    .into_iter()
                    .map(desktop_image_attachment)
                    .collect(),
                metadata: origin
                    .into_iter()
                    .map(|origin| ("origin".into(), Value::from(origin)))
                    .collect(),
            },
        },
    )
    .await?;
    if mode == Mode::Steer
        && after.active_turn_id.is_some()
        && after
            .receipt
            .as_ref()
            .is_some_and(|receipt| receipt.status == DialogQueueStatus::Queued)
    {
        // A turn can settle between admission and promotion. The host retains
        // the accepted message and dispatches it if it was not injected.
        after = match promote(app, &after, &prompt.id, false).await {
            Ok(promoted) => promoted,
            Err(error) => {
                log::debug!("Flint steering promotion lost its turn boundary: {error}");
                native_queue(
                    app,
                    &prompt.session_id,
                    Some(after.queue_epoch),
                    DialogQueueAction::Get {
                        turn_id: prompt.id.clone(),
                    },
                )
                .await?
            }
        };
    }
    let receipt = after
        .receipt
        .as_ref()
        .ok_or("Missing prompt admission receipt")?;
    prompt.status = status(receipt.status);
    if matches!(
        receipt.status,
        DialogQueueStatus::Failed | DialogQueueStatus::Interrupted
    ) {
        return Err(receipt
            .reason
            .clone()
            .unwrap_or_else(|| "Prompt admission failed".into()));
    }
    if receipt.status.is_pending() {
        native.insert(prompt.id.clone(), prompt.clone());
    }
    let pending = native_pending(&native, &after);
    publish(
        app,
        pending,
        (!receipt.status.is_pending()).then(|| prompt.clone()),
    )
    .await;
    Ok(prompt)
}

async fn native_queue(
    app: &AppHandle,
    session: &str,
    epoch: Option<String>,
    action: DialogQueueAction,
) -> Result<DialogQueueSnapshot, String> {
    super::runtime(app)
        .manage_dialog_queue(DialogQueueRequest {
            session_id: session.into(),
            queue_epoch: epoch,
            action,
        })
        .await
        .map_err(|error| error.into_message())
}

async fn promote(
    app: &AppHandle,
    snapshot: &DialogQueueSnapshot,
    id: &str,
    interrupt_active: bool,
) -> Result<DialogQueueSnapshot, String> {
    native_queue(
        app,
        &snapshot.session_id,
        Some(snapshot.queue_epoch.clone()),
        DialogQueueAction::Promote {
            turn_id: id.into(),
            operation_id: uuid::Uuid::new_v4().to_string(),
            expected_active_turn_id: snapshot.active_turn_id.clone(),
            interrupt_active,
        },
    )
    .await
}

fn status(status: DialogQueueStatus) -> Status {
    match status {
        DialogQueueStatus::SteeringPending | DialogQueueStatus::Steered => Status::Injected,
        DialogQueueStatus::Queued | DialogQueueStatus::Blocked => Status::Pending,
        DialogQueueStatus::Cancelled => Status::Cancelled,
        _ => Status::Dispatched,
    }
}

fn native_pending(native: &HashMap<String, Prompt>, snapshot: &DialogQueueSnapshot) -> Vec<Prompt> {
    snapshot
        .items
        .iter()
        .filter_map(|item| {
            let mut prompt = native.get(&item.turn_id)?.clone();
            prompt.status = status(item.status);
            Some(prompt)
        })
        .collect()
}

async fn steer_acp(
    app: &AppHandle,
    client: &str,
    binding: &AgentSessionWorkspaceBinding,
    prompt: &Prompt,
) -> Result<bool, String> {
    // Steering is model input, not a slash-command execution or an image prompt.
    if !prompt.acp_images.is_empty() || prompt.content.trim_start().starts_with('/') {
        return Ok(false);
    }
    let state = app.state::<AppState>();
    let service = state
        .acp_client_service
        .as_ref()
        .ok_or("ACP client service not initialized")?;
    service
        .steer_agent_session(
            client,
            &prompt.session_id,
            std::path::Path::new(acp_execution_root(binding)),
            &prompt.content,
        )
        .await
        .map_err(|error| error.to_string())
}

fn acp_execution_root(binding: &AgentSessionWorkspaceBinding) -> &str {
    binding
        .execution_target
        .as_ref()
        .map_or(binding.workspace_path.as_str(), |target| {
            target.root_path.as_str()
        })
}

async fn interrupt_for_steer(
    app: &AppHandle,
    client: &str,
    binding: &AgentSessionWorkspaceBinding,
    session: &str,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    let service = state
        .acp_client_service
        .as_ref()
        .ok_or("ACP client service not initialized")?;
    let Some(active) = service
        .execution_snapshot(session)
        .filter(|active| active.running && !active.cancelling)
    else {
        return Ok(());
    };
    let Some(turn) = active.projection.active_turn_id.as_deref() else {
        return Ok(());
    };
    service
        .cancel_agent_session(
            client,
            Some(acp_execution_root(binding).to_owned()),
            session.into(),
            Some(turn),
        )
        .await
        .map_err(|error| error.to_string())
}

async fn drain_acp(
    app: &AppHandle,
    queue: &mut TurnQueueManager<Prompt>,
    session: &str,
    client: &str,
    binding: &AgentSessionWorkspaceBinding,
) -> Result<Option<Prompt>, String> {
    let Some(prompt) = queue.list(session).next() else {
        return Ok(None);
    };
    let request = StartAcpDialogTurnRequest {
        session_id: session.into(),
        client_id: client.into(),
        user_input: prompt.content.clone(),
        turn_id: prompt.id.clone(),
        workspace_id: binding.workspace_id.clone(),
        workspace_path: Some(binding.workspace_path.clone()),
        original_user_input: prompt
            .composer_draft
            .as_ref()
            .and_then(|draft| draft.get("value"))
            .and_then(Value::as_str)
            .map(str::to_owned),
        image_contexts: (!prompt.acp_images.is_empty()).then(|| prompt.acp_images.to_vec()),
        attachments: Vec::new(),
        user_message_metadata: prompt
            .origin
            .map(|origin| serde_json::json!({"origin": origin})),
        remote_connection_id: None,
        remote_ssh_host: None,
        timeout_seconds: None,
    };
    match start_acp_dialog_turn(app.state::<AppState>(), app.clone(), request).await {
        Ok(()) => {
            let mut dispatched = queue.take(session, |_| true).expect("admitted queue head");
            dispatched.status = Status::Dispatched;
            Ok(Some(dispatched))
        }
        Err(error) if error == ACP_BUSY => Ok(None),
        Err(error) => Err(error),
    }
}

async fn publish(
    app: &AppHandle,
    pending: impl IntoIterator<Item = Prompt>,
    receipt: Option<Prompt>,
) {
    let messages: Vec<_> = pending.into_iter().chain(receipt).collect();
    super::emit(app, UPDATED, messages).await;
}

pub(super) async fn on_event(app: &AppHandle, name: &str, event: &Value) {
    let (Some(session), Some(turn)) = (event["sessionId"].as_str(), event["turnId"].as_str())
    else {
        return;
    };
    let state = app.state::<TurnState>();
    // Reconcile the native projection on lifecycle events; only ACP needs a
    // desktop-driven dispatch after the previous turn settles.
    {
        let mut native = state.native.lock().await;
        if native.values().any(|entry| entry.session_id == session) {
            if let Ok(snapshot) = native_queue(app, session, None, DialogQueueAction::List).await {
                let pending = native_pending(&native, &snapshot);
                let mut settled = Vec::new();
                native.retain(|id, entry| {
                    if entry.session_id != session
                        || snapshot.items.iter().any(|item| item.turn_id == *id)
                    {
                        return true;
                    }
                    let mut entry = entry.clone();
                    if id == turn || entry.status == Status::Pending {
                        entry.status = Status::Dispatched;
                    }
                    settled.push(entry);
                    false
                });
                super::emit(
                    app,
                    UPDATED,
                    pending.into_iter().chain(settled).collect::<Vec<_>>(),
                )
                .await;
            }
        }
    }
    if name != "agentic://dialog-turn-started" {
        advance_acp(app, session).await;
    }
}

pub(super) async fn cancel_acp_followups(app: &AppHandle, session: &str) {
    let state = app.state::<TurnState>();
    let mut acp = state.acp.lock().await;
    let mut cancelled = Vec::new();
    while let Some(mut prompt) = acp.take(session, |_| true) {
        prompt.status = Status::Cancelled;
        cancelled.push(prompt);
    }
    if !cancelled.is_empty() {
        super::emit(app, UPDATED, cancelled).await;
    }
}

pub(super) async fn advance_acp(app: &AppHandle, session: &str) -> Option<Prompt> {
    let state = app.state::<TurnState>();
    let mut acp = state.acp.lock().await;
    if acp.list(session).next().is_some() {
        let result = async {
            let (agent, binding) = session_route(app, session).await?;
            let client = agent
                .strip_prefix("acp:")
                .ok_or("Session no longer uses ACP")?;
            drain_acp(app, &mut acp, session, client, &binding).await
        }
        .await;
        match result {
            Ok(Some(prompt)) => {
                publish(app, acp.list(session).cloned(), Some(prompt.clone())).await;
                return Some(prompt);
            }
            Ok(None) => (),
            Err(error) => {
                log::warn!("Flint could not dispatch queued ACP prompt for {session}: {error}")
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::{
        is_remote_workspace_binding, normalize_composer_draft, persisted_acp_agent, Mode, Prompt,
        Status,
    };
    use openbitfun_agent_runtime::sdk::AgentSessionWorkspaceBinding;
    use openbitfun_core::service::session::SessionMetadata;
    use openbitfun_core_types::WorkspaceKind;
    use serde_json::json;

    #[test]
    fn queue_routes_current_and_legacy_acp_records_without_native_restore() {
        let mut record = SessionMetadata::new(
            "assistant-session".into(),
            "Assistant".into(),
            "acp:omp".into(),
            "provider-a/glm-5.3-flash".into(),
        );
        assert_eq!(
            persisted_acp_agent(&record).unwrap().as_deref(),
            Some("acp:omp")
        );

        record.agent_type = "Standard".into();
        record.model_name = "primary".into();
        record.custom_metadata = Some(json!({ "provider": "acp", "acpClientId": "omp" }));
        assert_eq!(
            persisted_acp_agent(&record).unwrap().as_deref(),
            Some("acp:omp")
        );

        record.custom_metadata = Some(json!({ "provider": "acp" }));
        assert!(persisted_acp_agent(&record).is_err());

        record.custom_metadata = None;
        assert_eq!(persisted_acp_agent(&record).unwrap(), None);
    }

    #[test]
    fn prompt_exposes_the_composer_draft_without_its_shared_wrapper() {
        let prompt = Prompt {
            id: "prompt-1".into(),
            session_id: "session-1".into(),
            content: "context\n\nhello".into(),
            mode: Mode::Queue,
            created_at: "2026-01-01T00:00:00Z".into(),
            status: Status::Pending,
            origin: None,
            composer_draft: Some(std::sync::Arc::new(json!({
                "value": "hello",
                "contexts": [],
            }))),
            acp_images: std::sync::Arc::default(),
        };
        let serialized = serde_json::to_value(&prompt).unwrap();
        assert_eq!(serialized["composerDraft"]["value"], "hello");
        assert_eq!(serialized["sessionId"], "session-1");
        assert_eq!(serialized["mode"], "queue");

        let empty = Prompt {
            composer_draft: None,
            ..prompt
        };
        assert!(serde_json::to_value(&empty)
            .unwrap()
            .get("composerDraft")
            .is_none());
    }

    #[test]
    fn normalize_composer_draft_fills_missing_contexts_and_pastes() {
        let normalized = normalize_composer_draft(Some(json!({ "value": "summary only" })))
            .expect("object draft should be preserved");
        assert_eq!(normalized["value"], "summary only");
        assert_eq!(normalized["contexts"], json!([]));
        assert_eq!(normalized["pendingLargePastes"], json!({}));

        let with_invalid_fields = normalize_composer_draft(Some(json!({
            "value": "bad shape",
            "contexts": null,
            "pendingLargePastes": []
        })))
        .expect("object draft should be repaired");
        assert_eq!(with_invalid_fields["contexts"], json!([]));
        assert_eq!(with_invalid_fields["pendingLargePastes"], json!({}));

        assert!(normalize_composer_draft(Some(json!(null))).is_none());
        assert!(normalize_composer_draft(None).is_none());
    }

    #[test]
    fn is_remote_workspace_binding_allows_local_and_assistant_even_with_localhost_hostname() {
        let local_assistant = AgentSessionWorkspaceBinding {
            workspace_kind: Some(WorkspaceKind::Assistant),
            project_workspace_id: Some("local_ws".into()),
            workspace_id: Some("local_ws".into()),
            workspace_path: "C:/Users/demo/.flint/personal_assistant/workspace-7dfb0544".into(),
            project_workspace_path: Some(
                "C:/Users/demo/.flint/personal_assistant/workspace-7dfb0544".into(),
            ),
            execution_target: None,
            remote_connection_id: None,
            remote_ssh_host: None,
        };
        assert!(!is_remote_workspace_binding(&local_assistant));

        let legacy_localhost_assistant = AgentSessionWorkspaceBinding {
            remote_ssh_host: Some("localhost".into()),
            ..local_assistant.clone()
        };
        assert!(!is_remote_workspace_binding(&legacy_localhost_assistant));

        let legacy_localhost_normal = AgentSessionWorkspaceBinding {
            workspace_kind: Some(WorkspaceKind::Normal),
            remote_ssh_host: Some("LOCALHOST".into()),
            ..local_assistant.clone()
        };
        assert!(!is_remote_workspace_binding(&legacy_localhost_normal));

        let remote_ssh_tunnel_localhost = AgentSessionWorkspaceBinding {
            workspace_kind: Some(WorkspaceKind::Remote),
            remote_connection_id: Some("ssh-localhost-2222".into()),
            remote_ssh_host: Some("localhost".into()),
            ..local_assistant.clone()
        };
        assert!(is_remote_workspace_binding(&remote_ssh_tunnel_localhost));

        let remote_connection_only = AgentSessionWorkspaceBinding {
            workspace_kind: Some(WorkspaceKind::Normal),
            remote_connection_id: Some("ssh-seoul".into()),
            remote_ssh_host: None,
            ..local_assistant.clone()
        };
        assert!(is_remote_workspace_binding(&remote_connection_only));

        let unknown_kind_with_host_fails_closed = AgentSessionWorkspaceBinding {
            workspace_kind: None,
            remote_connection_id: None,
            remote_ssh_host: Some("localhost".into()),
            ..local_assistant.clone()
        };
        assert!(is_remote_workspace_binding(
            &unknown_kind_with_host_fails_closed
        ));

        let local_kind_with_non_localhost_host_fails_closed = AgentSessionWorkspaceBinding {
            workspace_kind: Some(WorkspaceKind::Normal),
            remote_connection_id: None,
            remote_ssh_host: Some("40.82.153.145".into()),
            ..local_assistant
        };
        assert!(is_remote_workspace_binding(
            &local_kind_with_non_localhost_host_fails_closed
        ));
    }
}

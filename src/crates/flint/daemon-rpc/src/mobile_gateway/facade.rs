//! Aggregated `mobile/v1` JSON-RPC 2.0 facade (14 MVP methods) backed directly
//! by the live [`DaemonRouter`].

use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;

use flint_mobile_protocol::{
    methods, now_unix_secs, ApprovalDecision, JsonRpcRequest, JsonRpcResponse,
    MobileAlertDismissParams, MobileAlertDismissResult, MobileApprovalItem,
    MobileApprovalsListParams, MobileApprovalsListResult, MobileApprovalsResolveParams,
    MobileApprovalsResolveResult, MobileAssistantSummary, MobileAssistantsListResult,
    MobileChatAbortParams, MobileChatAbortResult, MobileChatSendParams, MobileChatSendResult,
    MobileChatTurn, MobileCockpitAlert, MobileCockpitMission, MobileCockpitOverviewResult,
    MobileEventsSyncParams, MobileHostStatusResult, MobileJobAction, MobileJobActionParams,
    MobileJobActionResult, MobileJobDetailParams, MobileJobDetailResult, MobileJobKind,
    MobileJobSummary, MobileSessionHistoryParams, MobileSessionHistoryResult,
    MobileSessionSubscribeParams, MobileSessionSubscribeResult, MobileSessionSummary,
    MobileSessionsListParams, MobileSessionsListResult, MobileToolCallSummary,
};
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{json, Value};

use crate::mobile_gateway::{
    events::{str_field, LiveApprovalKind},
    session::ClientSubscription,
    MobileGatewayManager,
};
use crate::{
    DaemonEventBus, DaemonRouter, ERR_COMMAND_FAILED, ERR_INVALID_REQUEST, ERR_METHOD_NOT_FOUND,
};

/// Dispatch one decrypted `mobile/v1` JSON-RPC 2.0 request to the live daemon router.
pub(crate) async fn dispatch_mobile_rpc(
    gateway: &Arc<MobileGatewayManager>,
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
    client_id: &str,
    request: JsonRpcRequest,
) -> JsonRpcResponse {
    let id = request.id.clone();
    let method = request.method.as_str();
    let params = request.params;

    let outcome: Result<Value, (i64, String)> = match method {
        methods::MOBILE_HOST_STATUS => handle_host_status(gateway, router, events)
            .await
            .and_then(to_rpc_value),
        methods::MOBILE_EVENTS_SYNC => {
            parse_params::<MobileEventsSyncParams>(params).and_then(|p| {
                let res = gateway.event_hub().sync(p.after_seq, p.epoch, p.limit);
                to_rpc_value(res)
            })
        }
        methods::MOBILE_ASSISTANTS_LIST => handle_assistants_list(router, events)
            .await
            .and_then(to_rpc_value),
        methods::MOBILE_SESSIONS_LIST => match parse_params::<MobileSessionsListParams>(params) {
            Ok(p) => handle_sessions_list(router, events, p)
                .await
                .and_then(to_rpc_value),
            Err(e) => Err(e),
        },
        methods::MOBILE_SESSION_HISTORY => {
            match parse_params::<MobileSessionHistoryParams>(params) {
                Ok(p) => handle_session_history(router, events, p)
                    .await
                    .and_then(to_rpc_value),
                Err(e) => Err(e),
            }
        }
        methods::MOBILE_CHAT_SEND => match parse_params::<MobileChatSendParams>(params) {
            Ok(p) => handle_chat_send(router, events, p)
                .await
                .and_then(to_rpc_value),
            Err(e) => Err(e),
        },
        methods::MOBILE_CHAT_ABORT => match parse_params::<MobileChatAbortParams>(params) {
            Ok(p) => handle_chat_abort(router, events, p)
                .await
                .and_then(to_rpc_value),
            Err(e) => Err(e),
        },
        methods::MOBILE_SESSION_SUBSCRIBE => {
            match parse_params::<MobileSessionSubscribeParams>(params) {
                Ok(p) => {
                    gateway.set_client_subscription(
                        client_id,
                        ClientSubscription {
                            assistant_id: p.assistant_id,
                            session_id: p.session_id,
                        },
                    );
                    to_rpc_value(MobileSessionSubscribeResult {
                        subscribed: true,
                        latest_seq: gateway.event_hub().latest_seq(),
                        epoch: gateway.event_hub().epoch(),
                    })
                }
                Err(e) => Err(e),
            }
        }
        methods::MOBILE_APPROVALS_LIST => match parse_params::<MobileApprovalsListParams>(params) {
            Ok(p) => handle_approvals_list(gateway, router, events, p)
                .await
                .and_then(to_rpc_value),
            Err(e) => Err(e),
        },
        methods::MOBILE_APPROVALS_RESOLVE => {
            match parse_params::<MobileApprovalsResolveParams>(params) {
                Ok(p) => handle_approvals_resolve(gateway, router, events, p)
                    .await
                    .and_then(to_rpc_value),
                Err(e) => Err(e),
            }
        }
        methods::MOBILE_COCKPIT_OVERVIEW => handle_cockpit_overview(router, events)
            .await
            .and_then(to_rpc_value),
        methods::MOBILE_JOB_DETAIL => match parse_params::<MobileJobDetailParams>(params) {
            Ok(p) => handle_job_detail(router, events, p)
                .await
                .and_then(to_rpc_value),
            Err(e) => Err(e),
        },
        methods::MOBILE_JOB_ACTION => match parse_params::<MobileJobActionParams>(params) {
            Ok(p) => handle_job_action(router, events, p)
                .await
                .and_then(to_rpc_value),
            Err(e) => Err(e),
        },
        methods::MOBILE_ALERT_DISMISS => match parse_params::<MobileAlertDismissParams>(params) {
            Ok(p) => handle_alert_dismiss(router, events, p)
                .await
                .and_then(to_rpc_value),
            Err(e) => Err(e),
        },
        other => Err((
            i64::from(ERR_METHOD_NOT_FOUND),
            format!("Unknown mobile/v1 method '{other}'"),
        )),
    };

    match outcome {
        Ok(result) => JsonRpcResponse {
            jsonrpc: flint_mobile_protocol::JSONRPC_VERSION.to_string(),
            id,
            result: Some(result),
            error: None,
        },
        Err((code, message)) => JsonRpcResponse::err(id, code, message),
    }
}

fn parse_params<T: DeserializeOwned>(params: Value) -> Result<T, (i64, String)> {
    let target = if params.is_null() { json!({}) } else { params };
    serde_json::from_value(target).map_err(|err| {
        (
            i64::from(ERR_INVALID_REQUEST),
            format!("Invalid mobile/v1 params: {err}"),
        )
    })
}

fn to_rpc_value<T: Serialize>(value: T) -> Result<Value, (i64, String)> {
    serde_json::to_value(value).map_err(|err| {
        (
            i64::from(ERR_COMMAND_FAILED),
            format!("Failed to serialize mobile/v1 response: {err}"),
        )
    })
}

async fn call_daemon(
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
    command: &str,
    params: Value,
) -> Result<Value, (i64, String)> {
    let resp = router.dispatch(command, params, events.clone()).await;
    if let Some(err) = resp.error {
        Err((i64::from(err.code), err.message))
    } else {
        Ok(resp.result.unwrap_or(Value::Null))
    }
}

async fn call_daemon_optional(
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
    command: &str,
    params: Value,
) -> Option<Value> {
    call_daemon(router, events, command, params).await.ok()
}

// ---------------------------------------------------------------------------
// 1. mobile.host.status
// ---------------------------------------------------------------------------

async fn handle_host_status(
    gateway: &Arc<MobileGatewayManager>,
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
) -> Result<MobileHostStatusResult, (i64, String)> {
    let daemon_version = call_daemon_optional(router, events, "get_app_version", json!({}))
        .await
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| gateway.app_version().to_string());

    let assistants = handle_assistants_list(router, events)
        .await
        .map(|r| r.assistants.len() as u32)
        .unwrap_or(0);

    let pending_approvals = handle_approvals_list(
        gateway,
        router,
        events,
        MobileApprovalsListParams {
            include_resolved: Some(false),
        },
    )
    .await
    .map(|r| r.pending.len() as u32)
    .unwrap_or(0);

    let bg_jobs = call_daemon_optional(router, events, "flint_bg_job_list", json!({}))
        .await
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    let workers = call_daemon_optional(router, events, "flint_worker_list", json!({}))
        .await
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();

    let running_jobs = bg_jobs
        .iter()
        .chain(workers.iter())
        .filter(|item| is_running_status(str_field(item, &["status"]).unwrap_or("")))
        .count() as u32;

    Ok(MobileHostStatusResult {
        host_id: gateway.host_id(),
        host_name: gateway.host_name(),
        daemon_version,
        active_assistants: assistants,
        pending_approvals,
        running_jobs,
        epoch: gateway.event_hub().epoch(),
        latest_seq: gateway.event_hub().latest_seq(),
    })
}

// ---------------------------------------------------------------------------
// 3. mobile.assistants.list
// ---------------------------------------------------------------------------

async fn handle_assistants_list(
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
) -> Result<MobileAssistantsListResult, (i64, String)> {
    let workspaces = call_daemon_optional(router, events, "get_assistant_workspaces", json!({}))
        .await
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();

    let overview = call_daemon_optional(router, events, "flint_super_agent_overview", json!({}))
        .await
        .unwrap_or(Value::Null);
    let profiles = overview
        .get("profiles")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut assistants = Vec::new();
    let mut seen_ids = HashSet::new();

    for ws in &workspaces {
        let ws_id = str_field(ws, &["id"]).unwrap_or("");
        let assistant_id = str_field(ws, &["assistantId", "assistant_id"])
            .filter(|s| !s.is_empty())
            .unwrap_or(ws_id);
        if assistant_id.is_empty() || !seen_ids.insert(assistant_id.to_string()) {
            continue;
        }
        let matching_profile = profiles.iter().find(|p| {
            str_field(p, &["assistantId", "assistant_id", "workspaceId", "id"])
                .is_some_and(|pid| pid == assistant_id || pid == ws_id)
        });
        let name = str_field(ws, &["name"])
            .or_else(|| matching_profile.and_then(|p| str_field(p, &["name", "displayName"])))
            .unwrap_or(assistant_id)
            .to_string();
        let role = matching_profile
            .and_then(|p| str_field(p, &["role", "specialty", "description"]))
            .or_else(|| str_field(ws, &["description"]))
            .map(str::to_string);
        let status = str_field(ws, &["status"])
            .or_else(|| matching_profile.and_then(|p| str_field(p, &["status"])))
            .unwrap_or("active")
            .to_string();
        let avatar = str_field(ws, &["avatar"]).map(str::to_string);
        let emoji = str_field(ws, &["emoji"]).map(str::to_string);
        let updated_at = ts_field(ws, &["lastAccessed", "last_accessed", "updatedAt"]);

        assistants.push(MobileAssistantSummary {
            assistant_id: assistant_id.to_string(),
            name,
            role,
            avatar,
            emoji,
            status,
            active_session_id: None,
            unread_count: 0,
            updated_at,
        });
    }

    // Include any Super-Agent profile cards not backed by a workspace entry yet.
    for p in &profiles {
        let Some(aid) =
            str_field(p, &["assistantId", "assistant_id", "id"]).filter(|s| !s.is_empty())
        else {
            continue;
        };
        if !seen_ids.insert(aid.to_string()) {
            continue;
        }
        assistants.push(MobileAssistantSummary {
            assistant_id: aid.to_string(),
            name: str_field(p, &["name", "displayName"])
                .unwrap_or(aid)
                .to_string(),
            role: str_field(p, &["role", "specialty", "description"]).map(str::to_string),
            avatar: str_field(p, &["avatar"]).map(str::to_string),
            emoji: str_field(p, &["emoji"]).map(str::to_string),
            status: str_field(p, &["status"]).unwrap_or("idle").to_string(),
            active_session_id: None,
            unread_count: 0,
            updated_at: ts_field(p, &["updatedAt", "updated_at"]),
        });
    }

    Ok(MobileAssistantsListResult { assistants })
}

// ---------------------------------------------------------------------------
// 4. mobile.sessions.list
// ---------------------------------------------------------------------------

async fn handle_sessions_list(
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
    params: MobileSessionsListParams,
) -> Result<MobileSessionsListResult, (i64, String)> {
    let limit = params.limit.unwrap_or(50).clamp(1, 200);
    let mut sessions = Vec::new();

    if let Some(resp) = call_daemon_optional(
        router,
        events,
        "flint_super_agent_list_sessions",
        json!({
            "request": {
                "assistantId": params.assistant_id,
                "limit": limit,
            }
        }),
    )
    .await
    {
        if let Some(arr) = resp.get("sessions").and_then(Value::as_array) {
            for s in arr {
                if let Some(mapped) = map_session_summary(s, &params.assistant_id) {
                    sessions.push(mapped);
                }
            }
        }
    }

    if sessions.is_empty() {
        if let Some(ws) = resolve_assistant_workspace(router, events, &params.assistant_id).await {
            if let Some(resp) = call_daemon_optional(
                router,
                events,
                "list_sessions",
                json!({
                    "request": {
                        "workspaceId": ws.id,
                        "workspacePath": ws.root_path,
                    }
                }),
            )
            .await
            {
                let items = resp
                    .as_array()
                    .or_else(|| resp.get("sessions").and_then(Value::as_array))
                    .cloned()
                    .unwrap_or_default();
                for s in items.iter().take(limit as usize) {
                    if let Some(mapped) = map_session_summary(s, &params.assistant_id) {
                        sessions.push(mapped);
                    }
                }
            }
        }
    }

    Ok(MobileSessionsListResult { sessions })
}

fn map_session_summary(s: &Value, assistant_id: &str) -> Option<MobileSessionSummary> {
    let session_id = str_field(s, &["sessionId", "session_id", "id"])?.to_string();
    let title = str_field(s, &["title", "sessionName", "session_name"])
        .unwrap_or("Untitled session")
        .to_string();
    let status = str_field(s, &["status"]).unwrap_or("active").to_string();
    let turn_count = u64_field(s, &["turnCount", "turn_count"]).unwrap_or(0) as u32;
    let updated_at = ts_field(
        s,
        &[
            "lastActiveAt",
            "last_active_at",
            "updatedAt",
            "updated_at",
            "createdAt",
        ],
    )
    .unwrap_or(0);
    let created_at = ts_field(s, &["createdAt", "created_at"]).unwrap_or(updated_at);
    let preview = str_field(
        s,
        &["lastMessagePreview", "last_message_preview", "preview"],
    )
    .map(str::to_string);

    Some(MobileSessionSummary {
        session_id,
        assistant_id: str_field(s, &["assistantId", "assistant_id"])
            .unwrap_or(assistant_id)
            .to_string(),
        title,
        status,
        turn_count,
        last_message_preview: preview,
        created_at,
        updated_at,
    })
}

// ---------------------------------------------------------------------------
// 5. mobile.session.history
// ---------------------------------------------------------------------------

async fn handle_session_history(
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
    params: MobileSessionHistoryParams,
) -> Result<MobileSessionHistoryResult, (i64, String)> {
    let ws = resolve_assistant_workspace(router, events, &params.assistant_id).await;
    let mut req = json!({
        "sessionId": params.session_id,
    });
    if let Some(ws) = ws {
        req["workspaceId"] = Value::String(ws.id);
        req["workspacePath"] = Value::String(ws.root_path);
    }

    let raw_turns = call_daemon(
        router,
        events,
        "load_session_turns",
        json!({ "request": req }),
    )
    .await?
    .as_array()
    .cloned()
    .unwrap_or_default();

    let mut all_turns: Vec<MobileChatTurn> = Vec::new();
    for raw in &raw_turns {
        let turn_id = str_field(raw, &["turnId", "turn_id"])
            .unwrap_or("")
            .to_string();
        let created_at = ts_field(raw, &["timestamp", "createdAt", "created_at"]).unwrap_or(0);
        let state = str_field(raw, &["status", "state"])
            .unwrap_or("completed")
            .to_lowercase();

        // User message entry
        let user_content = raw
            .get("userMessage")
            .or_else(|| raw.get("user_message"))
            .and_then(|u| str_field(u, &["content", "text"]))
            .unwrap_or("")
            .to_string();
        if !user_content.is_empty() {
            all_turns.push(MobileChatTurn {
                turn_id: format!("{turn_id}:user"),
                role: "user".to_string(),
                content: user_content,
                state: "completed".to_string(),
                created_at,
                updated_at: Some(created_at),
                tool_calls: Vec::new(),
            });
        }

        // Assistant response synthesized across modelRounds
        let mut assistant_text = String::new();
        let mut tool_calls = Vec::new();
        if let Some(rounds) = raw
            .get("modelRounds")
            .or_else(|| raw.get("model_rounds"))
            .and_then(Value::as_array)
        {
            for round in rounds {
                if let Some(items) = round
                    .get("textItems")
                    .or_else(|| round.get("text_items"))
                    .and_then(Value::as_array)
                {
                    for item in items {
                        if let Some(text) = str_field(item, &["content", "text"]) {
                            if !assistant_text.is_empty() && !text.is_empty() {
                                assistant_text.push('\n');
                            }
                            assistant_text.push_str(text);
                        }
                    }
                }
                if let Some(tools) = round
                    .get("toolItems")
                    .or_else(|| round.get("tool_items"))
                    .and_then(Value::as_array)
                {
                    for tool in tools {
                        let tid = str_field(tool, &["id", "toolCallId", "callId"])
                            .unwrap_or("")
                            .to_string();
                        let name = str_field(tool, &["toolName", "name", "tool_name"])
                            .unwrap_or("tool")
                            .to_string();
                        let tstatus = str_field(tool, &["status"])
                            .unwrap_or("completed")
                            .to_string();
                        let summary = str_field(tool, &["summary", "title", "description"])
                            .map(str::to_string);
                        tool_calls.push(MobileToolCallSummary {
                            id: tid,
                            name,
                            status: tstatus,
                            summary,
                        });
                    }
                }
            }
        }

        if !assistant_text.is_empty() || !tool_calls.is_empty() || !turn_id.is_empty() {
            all_turns.push(MobileChatTurn {
                turn_id,
                role: "assistant".to_string(),
                content: assistant_text,
                state,
                created_at,
                updated_at: ts_field(raw, &["endTime", "end_time", "updatedAt"]),
                tool_calls,
            });
        }
    }

    let limit = params.limit.unwrap_or(50).clamp(1, 200) as usize;
    let end_idx = if let Some(before) = params.before_turn_id.as_deref() {
        all_turns
            .iter()
            .position(|t| t.turn_id == before)
            .unwrap_or(all_turns.len())
    } else {
        all_turns.len()
    };

    let start_idx = end_idx.saturating_sub(limit);
    let has_more = start_idx > 0;
    let turns = all_turns[start_idx..end_idx].to_vec();

    Ok(MobileSessionHistoryResult {
        session_id: params.session_id,
        turns,
        has_more,
    })
}

// ---------------------------------------------------------------------------
// 6. mobile.chat.send
// ---------------------------------------------------------------------------

async fn handle_chat_send(
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
    params: MobileChatSendParams,
) -> Result<MobileChatSendResult, (i64, String)> {
    let content = params.content.trim().to_string();
    if content.is_empty() {
        return Err((
            i64::from(ERR_INVALID_REQUEST),
            "Chat message content must not be empty".to_string(),
        ));
    }

    let ws = resolve_assistant_workspace(router, events, &params.assistant_id).await;
    let session_id = match params
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(existing) => existing.to_string(),
        None => {
            let mut create_req = json!({
                "sessionName": content.chars().take(48).collect::<String>(),
                "agentType": params.mode.as_deref().unwrap_or("agentic"),
                "source": "mobile_gateway",
            });
            if let Some(ref ws) = ws {
                create_req["workspaceId"] = Value::String(ws.id.clone());
                create_req["workspacePath"] = Value::String(ws.root_path.clone());
            }
            let created = call_daemon(
                router,
                events,
                "create_session",
                json!({ "request": create_req }),
            )
            .await?;
            str_field(&created, &["sessionId", "session_id"])
                .ok_or_else(|| {
                    (
                        i64::from(ERR_COMMAND_FAILED),
                        "create_session did not return sessionId".to_string(),
                    )
                })?
                .to_string()
        }
    };

    let turn_id = format!("mob_turn_{}", uuid::Uuid::new_v4().simple());
    let is_acp = session_id.starts_with("acp:")
        || ws
            .as_ref()
            .and_then(|w| w.harness_type.as_deref())
            .is_some_and(|h| h.eq_ignore_ascii_case("acp") || h.starts_with("acp:"));

    if is_acp {
        let client_id = ws
            .as_ref()
            .and_then(|w| w.acp_client_id.clone())
            .or_else(|| {
                session_id
                    .strip_prefix("acp:")
                    .and_then(|rest| rest.split(':').next())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| "antigravity".to_string());

        let mut acp_req = json!({
            "clientId": client_id,
            "sessionId": session_id,
            "turnId": turn_id,
            "userInput": content,
            "assistantId": params.assistant_id,
        });
        if let Some(ref ws) = ws {
            acp_req["workspaceId"] = Value::String(ws.id.clone());
            acp_req["workspacePath"] = Value::String(ws.root_path.clone());
        }
        call_daemon(
            router,
            events,
            "start_acp_dialog_turn",
            json!({ "request": acp_req }),
        )
        .await?;
    } else {
        let mut turn_req = json!({
            "sessionId": session_id,
            "turnId": turn_id,
            "userInput": content,
            "assistantId": params.assistant_id,
            "isAssistantWorkspace": true,
        });
        if let Some(mode) = params.mode.as_deref().filter(|s| !s.trim().is_empty()) {
            turn_req["presetId"] = Value::String(mode.to_string());
        }
        if let Some(ref ws) = ws {
            turn_req["workspaceId"] = Value::String(ws.id.clone());
            turn_req["workspacePath"] = Value::String(ws.root_path.clone());
        }
        call_daemon(
            router,
            events,
            "start_dialog_turn",
            json!({ "request": turn_req }),
        )
        .await?;
    }

    Ok(MobileChatSendResult {
        session_id,
        turn_id,
        queued: false,
    })
}

// ---------------------------------------------------------------------------
// 7. mobile.chat.abort
// ---------------------------------------------------------------------------

async fn handle_chat_abort(
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
    params: MobileChatAbortParams,
) -> Result<MobileChatAbortResult, (i64, String)> {
    let resp = call_daemon(
        router,
        events,
        "cancel_session",
        json!({ "request": { "sessionId": params.session_id } }),
    )
    .await?;
    let aborted = resp
        .get("cancelled")
        .or_else(|| resp.get("aborted"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Ok(MobileChatAbortResult { aborted })
}

// ---------------------------------------------------------------------------
// 9 & 10. mobile.approvals.list & mobile.approvals.resolve
// ---------------------------------------------------------------------------

async fn handle_approvals_list(
    gateway: &Arc<MobileGatewayManager>,
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
    params: MobileApprovalsListParams,
) -> Result<MobileApprovalsListResult, (i64, String)> {
    let mut pending = gateway.event_hub().pending_live_approvals();
    let mut seen: HashSet<String> = pending.iter().map(|i| i.approval_id.clone()).collect();

    let sa_items = call_daemon_optional(
        router,
        events,
        "flint_super_agent_list_approvals",
        json!({ "request": {} }),
    )
    .await
    .and_then(|v| v.as_array().cloned())
    .unwrap_or_default();

    let mut recent_resolved = if params.include_resolved == Some(true) {
        Some(gateway.event_hub().recent_resolved_approvals())
    } else {
        None
    };

    for raw in &sa_items {
        let Some(item) = map_super_agent_approval(raw) else {
            continue;
        };
        if item.status == "pending" {
            if seen.insert(item.approval_id.clone()) {
                pending.push(item);
            }
        } else if let Some(ref mut resolved_list) = recent_resolved {
            if !resolved_list
                .iter()
                .any(|existing| existing.approval_id == item.approval_id)
            {
                resolved_list.push(item);
            }
        }
    }

    pending.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(MobileApprovalsListResult {
        pending,
        recent_resolved,
    })
}

fn map_super_agent_approval(raw: &Value) -> Option<MobileApprovalItem> {
    let id = str_field(raw, &["id", "approvalId", "approval_id"])?.to_string();
    let status = str_field(raw, &["status"])
        .unwrap_or("pending")
        .to_lowercase();
    Some(MobileApprovalItem {
        approval_id: id,
        assistant_id: str_field(raw, &["leadAssistantId", "assistantId"]).map(str::to_string),
        session_id: str_field(raw, &["sessionId", "session_id"]).map(str::to_string),
        kind: str_field(raw, &["kind"])
            .unwrap_or("super_agent")
            .to_string(),
        title: str_field(raw, &["title"])
            .unwrap_or("Approval required")
            .to_string(),
        description: str_field(raw, &["summary", "description"]).map(str::to_string),
        status,
        tool_name: str_field(raw, &["toolName", "tool_name"]).map(str::to_string),
        risk_level: str_field(raw, &["riskLevel", "risk_level"]).map(str::to_string),
        created_at: ts_field(raw, &["createdAt", "created_at"]).unwrap_or(0),
        resolved_at: ts_field(raw, &["resolvedAt", "resolved_at"]),
        decision: None,
        note: str_field(raw, &["resolutionNote", "note"]).map(str::to_string),
    })
}

async fn handle_approvals_resolve(
    gateway: &Arc<MobileGatewayManager>,
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
    params: MobileApprovalsResolveParams,
) -> Result<MobileApprovalsResolveResult, (i64, String)> {
    let approval_id = params.approval_id.trim().to_string();
    if approval_id.is_empty() {
        return Err((
            i64::from(ERR_INVALID_REQUEST),
            "approvalId must not be empty".to_string(),
        ));
    }

    let approve = !matches!(params.decision, ApprovalDecision::Deny);
    let allow_session = matches!(params.decision, ApprovalDecision::AllowSession);

    if let Some(live) = gateway.event_hub().lookup_live_approval(&approval_id) {
        match live.kind {
            LiveApprovalKind::AcpPermission {
                allow_once_option_id,
                allow_session_option_id,
                deny_option_id,
            } => {
                let option_id = match params.decision {
                    ApprovalDecision::AllowOnce => allow_once_option_id,
                    ApprovalDecision::AllowSession => {
                        allow_session_option_id.or(allow_once_option_id)
                    }
                    ApprovalDecision::Deny => deny_option_id,
                };
                call_daemon(
                    router,
                    events,
                    "submit_acp_permission_response",
                    json!({
                        "request": {
                            "permissionId": approval_id,
                            "approve": approve,
                            "optionId": option_id,
                        }
                    }),
                )
                .await?;
            }
            LiveApprovalKind::ToolConfirmation | LiveApprovalKind::KernelPermission => {
                let resolved_via_tool = if approve {
                    call_daemon_optional(
                        router,
                        events,
                        "confirm_tool_execution",
                        json!({
                            "request": {
                                "toolCallId": approval_id,
                                "always": allow_session,
                            }
                        }),
                    )
                    .await
                    .and_then(|v| v.get("resolved").and_then(Value::as_bool))
                    .unwrap_or(false)
                } else {
                    call_daemon_optional(
                        router,
                        events,
                        "reject_tool_execution",
                        json!({
                            "request": {
                                "toolCallId": approval_id,
                                "reason": params.note,
                            }
                        }),
                    )
                    .await
                    .and_then(|v| v.get("resolved").and_then(Value::as_bool))
                    .unwrap_or(false)
                };

                if !resolved_via_tool {
                    let _ = call_daemon_optional(
                        router,
                        events,
                        "flint_kernel_resolve_permission",
                        json!({
                            "request": {
                                "callId": approval_id,
                                "allow": approve,
                                "reason": params.note,
                            }
                        }),
                    )
                    .await;
                }
            }
        }

        let _ = gateway.event_hub().mark_live_approval_resolved(
            &approval_id,
            params.decision,
            params.note,
        );
        return Ok(MobileApprovalsResolveResult {
            ok: true,
            approval_id,
        });
    }

    // Fall back to Super-Agent approval resolution.
    let sa_decision = if approve { "approve" } else { "reject" };
    call_daemon(
        router,
        events,
        "flint_super_agent_resolve_approvals",
        json!({
            "request": {
                "approvalIds": [approval_id],
                "decision": sa_decision,
                "note": params.note,
            }
        }),
    )
    .await?;

    Ok(MobileApprovalsResolveResult {
        ok: true,
        approval_id,
    })
}

// ---------------------------------------------------------------------------
// 11. mobile.cockpit.overview
// ---------------------------------------------------------------------------

async fn handle_cockpit_overview(
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
) -> Result<MobileCockpitOverviewResult, (i64, String)> {
    let overview = call_daemon_optional(router, events, "flint_super_agent_overview", json!({}))
        .await
        .unwrap_or(Value::Null);

    let missions = overview
        .get("missions")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|m| {
                    let id = str_field(m, &["id", "missionId"])?.to_string();
                    Some(MobileCockpitMission {
                        mission_id: id,
                        title: str_field(m, &["title"]).unwrap_or("Mission").to_string(),
                        status: str_field(m, &["status"]).unwrap_or("unknown").to_string(),
                        lead_assistant_id: str_field(m, &["leadAssistantId", "assistantId"])
                            .map(str::to_string),
                        updated_at: ts_field(m, &["updatedAt", "createdAt"]).unwrap_or(0),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let alerts = overview
        .get("activeAlerts")
        .or_else(|| overview.get("alerts"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|a| {
                    let id = str_field(a, &["id", "alertId"])?.to_string();
                    Some(MobileCockpitAlert {
                        alert_id: id,
                        kind: str_field(a, &["kind"]).unwrap_or("alert").to_string(),
                        severity: str_field(a, &["severity", "level"])
                            .unwrap_or("info")
                            .to_string(),
                        title: str_field(a, &["title"]).unwrap_or("Alert").to_string(),
                        message: str_field(a, &["message", "summary", "detail"])
                            .unwrap_or("")
                            .to_string(),
                        created_at: ts_field(a, &["createdAt", "updatedAt"]).unwrap_or(0),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let assistants = handle_assistants_list(router, events)
        .await
        .map(|r| r.assistants)
        .unwrap_or_default();

    let bg_jobs = call_daemon_optional(router, events, "flint_bg_job_list", json!({}))
        .await
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(|j| map_job_summary(j, MobileJobKind::BgJob))
        .collect();

    let workers = call_daemon_optional(router, events, "flint_worker_list", json!({}))
        .await
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(|w| map_job_summary(w, MobileJobKind::Worker))
        .collect();

    Ok(MobileCockpitOverviewResult {
        missions,
        assistants,
        bg_jobs,
        workers,
        alerts,
        updated_at: now_unix_secs(),
    })
}

fn map_job_summary(raw: &Value, kind: MobileJobKind) -> Option<MobileJobSummary> {
    let id = str_field(raw, &["id", "jobId", "workerId"])?.to_string();
    let title = str_field(raw, &["title", "name", "command"])
        .unwrap_or(&id)
        .to_string();
    let status = str_field(raw, &["status"]).unwrap_or("unknown").to_string();
    let exit_code = raw
        .get("exitCode")
        .or_else(|| raw.get("exit_code"))
        .and_then(Value::as_i64)
        .map(|c| c as i32);
    let updated_at =
        ts_field(raw, &["updatedAt", "finishedAt", "startedAt", "createdAt"]).unwrap_or(0);
    Some(MobileJobSummary {
        id,
        kind,
        title,
        status,
        exit_code,
        updated_at,
    })
}

// ---------------------------------------------------------------------------
// 12 & 13. mobile.job.detail & mobile.job.action
// ---------------------------------------------------------------------------

async fn handle_job_detail(
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
    params: MobileJobDetailParams,
) -> Result<MobileJobDetailResult, (i64, String)> {
    let tail_lines = params.tail_lines.unwrap_or(100).clamp(1, 2000) as usize;

    match params.kind {
        MobileJobKind::BgJob => {
            let job = call_daemon(
                router,
                events,
                "flint_bg_job_read",
                json!({ "request": { "jobId": params.id } }),
            )
            .await?;
            if job.is_null() {
                return Err((
                    i64::from(ERR_COMMAND_FAILED),
                    format!("Background job not found: {}", params.id),
                ));
            }
            let log_tail = if let Some(path) = str_field(&job, &["logPath", "log_path"]) {
                read_log_tail(path, tail_lines)
            } else {
                extract_string_array(&job, &["logTail", "recentLines", "tail"])
            };
            Ok(MobileJobDetailResult {
                id: str_field(&job, &["id", "jobId"])
                    .unwrap_or(&params.id)
                    .to_string(),
                kind: MobileJobKind::BgJob,
                title: str_field(&job, &["title", "command"])
                    .unwrap_or(&params.id)
                    .to_string(),
                status: str_field(&job, &["status"])
                    .unwrap_or("unknown")
                    .to_string(),
                exit_code: job
                    .get("exitCode")
                    .or_else(|| job.get("exit_code"))
                    .and_then(Value::as_i64)
                    .map(|c| c as i32),
                log_tail,
                updated_at: ts_field(&job, &["updatedAt", "finishedAt", "startedAt", "createdAt"])
                    .unwrap_or_else(now_unix_secs),
            })
        }
        MobileJobKind::Worker => {
            let view = call_daemon(
                router,
                events,
                "flint_worker_read",
                json!({
                    "request": {
                        "workerId": params.id,
                        "tail": tail_lines,
                    }
                }),
            )
            .await?;
            let worker_obj = view.get("worker").unwrap_or(&view);
            let mut log_tail =
                extract_string_array(&view, &["recentLines", "transcript", "logTail", "lines"]);
            if log_tail.is_empty() {
                if let Some(summary) = str_field(worker_obj, &["summary", "lastMessage"]) {
                    log_tail.push(summary.to_string());
                }
            }
            Ok(MobileJobDetailResult {
                id: str_field(worker_obj, &["id", "workerId"])
                    .unwrap_or(&params.id)
                    .to_string(),
                kind: MobileJobKind::Worker,
                title: str_field(worker_obj, &["title", "name", "role"])
                    .unwrap_or(&params.id)
                    .to_string(),
                status: str_field(worker_obj, &["status"])
                    .unwrap_or("unknown")
                    .to_string(),
                exit_code: worker_obj
                    .get("exitCode")
                    .or_else(|| worker_obj.get("exit_code"))
                    .and_then(Value::as_i64)
                    .map(|c| c as i32),
                log_tail,
                updated_at: ts_field(
                    worker_obj,
                    &["updatedAt", "finishedAt", "startedAt", "createdAt"],
                )
                .unwrap_or_else(now_unix_secs),
            })
        }
    }
}

async fn handle_job_action(
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
    params: MobileJobActionParams,
) -> Result<MobileJobActionResult, (i64, String)> {
    match params.kind {
        MobileJobKind::BgJob => match params.action {
            MobileJobAction::Cancel | MobileJobAction::Stop => {
                call_daemon(
                    router,
                    events,
                    "flint_bg_job_cancel",
                    json!({ "request": { "jobId": params.id } }),
                )
                .await?;
                Ok(MobileJobActionResult { ok: true })
            }
            MobileJobAction::Dismiss => {
                call_daemon(
                    router,
                    events,
                    "flint_bg_job_dismiss",
                    json!({ "request": { "jobId": params.id } }),
                )
                .await?;
                Ok(MobileJobActionResult { ok: true })
            }
            MobileJobAction::Send => Err((
                i64::from(ERR_INVALID_REQUEST),
                "Background jobs do not support 'send' action".to_string(),
            )),
        },
        MobileJobKind::Worker => match params.action {
            MobileJobAction::Stop | MobileJobAction::Cancel | MobileJobAction::Dismiss => {
                call_daemon(
                    router,
                    events,
                    "flint_worker_stop",
                    json!({
                        "request": {
                            "workerId": params.id,
                            "reason": params.message,
                        }
                    }),
                )
                .await?;
                Ok(MobileJobActionResult { ok: true })
            }
            MobileJobAction::Send => {
                let msg = params
                    .message
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        (
                            i64::from(ERR_INVALID_REQUEST),
                            "Worker 'send' action requires non-empty 'message'".to_string(),
                        )
                    })?;
                call_daemon(
                    router,
                    events,
                    "flint_worker_send",
                    json!({
                        "request": {
                            "workerId": params.id,
                            "content": msg,
                            "mode": "steer",
                        }
                    }),
                )
                .await?;
                Ok(MobileJobActionResult { ok: true })
            }
        },
    }
}

// ---------------------------------------------------------------------------
// 14. mobile.alert.dismiss
// ---------------------------------------------------------------------------

async fn handle_alert_dismiss(
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
    params: MobileAlertDismissParams,
) -> Result<MobileAlertDismissResult, (i64, String)> {
    if params.run_patrol == Some(true) {
        call_daemon(router, events, "flint_super_agent_run_patrol", json!({})).await?;
    }
    if params.dismiss_all == Some(true) || params.alert_id.is_some() {
        call_daemon(
            router,
            events,
            "flint_super_agent_dismiss_alert",
            json!({
                "request": {
                    "alertId": params.alert_id,
                    "dismissAll": params.dismiss_all.unwrap_or(false),
                }
            }),
        )
        .await?;
    }
    Ok(MobileAlertDismissResult { ok: true })
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

struct ResolvedAssistantWs {
    id: String,
    root_path: String,
    harness_type: Option<String>,
    acp_client_id: Option<String>,
}

async fn resolve_assistant_workspace(
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
    assistant_id: &str,
) -> Option<ResolvedAssistantWs> {
    let workspaces = call_daemon_optional(router, events, "get_assistant_workspaces", json!({}))
        .await?
        .as_array()?
        .clone();
    let needle = assistant_id.trim();
    workspaces.into_iter().find_map(|ws| {
        let id = str_field(&ws, &["id"])?;
        let aid = str_field(&ws, &["assistantId", "assistant_id"]).unwrap_or("");
        let name = str_field(&ws, &["name"]).unwrap_or("");
        if id == needle || aid == needle || name.eq_ignore_ascii_case(needle) {
            Some(ResolvedAssistantWs {
                id: id.to_string(),
                root_path: str_field(&ws, &["rootPath", "root_path"])
                    .unwrap_or("")
                    .to_string(),
                harness_type: str_field(&ws, &["harnessType", "harness_type"]).map(str::to_string),
                acp_client_id: str_field(&ws, &["acpClientId", "acp_client_id"])
                    .map(str::to_string),
            })
        } else {
            None
        }
    })
}

fn is_running_status(status: &str) -> bool {
    matches!(
        status.to_lowercase().as_str(),
        "running" | "queued" | "pending" | "active" | "in_progress"
    )
}

fn u64_field(value: &Value, keys: &[&str]) -> Option<u64> {
    for key in keys {
        if let Some(n) = value.get(*key).and_then(Value::as_u64) {
            return Some(n);
        }
    }
    None
}

fn ts_field(value: &Value, keys: &[&str]) -> Option<i64> {
    for key in keys {
        if let Some(v) = value.get(*key) {
            if let Some(n) = v.as_i64() {
                // Convert millisecond timestamps to Unix seconds when clearly in ms.
                return Some(if n > 10_000_000_000 { n / 1000 } else { n });
            }
            if let Some(s) = v.as_str() {
                if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
                    return Some(dt.timestamp());
                }
            }
        }
    }
    None
}

fn extract_string_array(value: &Value, keys: &[&str]) -> Vec<String> {
    for key in keys {
        if let Some(arr) = value.get(*key).and_then(Value::as_array) {
            let lines: Vec<String> = arr
                .iter()
                .filter_map(|item| {
                    item.as_str().map(str::to_string).or_else(|| {
                        str_field(item, &["text", "line", "message"]).map(str::to_string)
                    })
                })
                .collect();
            if !lines.is_empty() {
                return lines;
            }
        }
    }
    Vec::new()
}

fn read_log_tail(path: &str, max_lines: usize) -> Vec<String> {
    if !Path::new(path).is_file() {
        return Vec::new();
    }
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let lines: Vec<String> = raw.lines().map(str::to_string).collect();
    let start = lines.len().saturating_sub(max_lines);
    lines[start..].to_vec()
}

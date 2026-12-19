use super::*;

// ============================================================================
// 6. Command Registration (`register_kernel_commands`)
// ============================================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KernelSubmitTurnRequest {
    #[serde(alias = "session_id")]
    session_id: String,
    text: String,
    #[serde(default)]
    images: Vec<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KernelSessionIdRequest {
    #[serde(alias = "session_id")]
    session_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KernelSwitchPresetRequest {
    #[serde(alias = "session_id")]
    session_id: String,
    #[serde(alias = "preset_id")]
    preset_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KernelSwitchModelRequest {
    #[serde(alias = "session_id")]
    session_id: String,
    #[serde(alias = "model_id")]
    model_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KernelSwitchBranchRequest {
    #[serde(alias = "session_id")]
    session_id: String,
    #[serde(alias = "target_entry_id")]
    target_entry_id: String,
    #[serde(default, alias = "branch_summary")]
    branch_summary: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KernelResolvePermissionRequest {
    #[serde(alias = "call_id", alias = "requestId", alias = "request_id")]
    call_id: String,
    allow: bool,
    #[serde(default, alias = "feedback")]
    reason: Option<String>,
}

/// Registers all native `flint_kernel_*` commands and FlowChat dialog execution, streaming,
/// tool confirmation, permission, and session-control commands onto `DaemonRouter`.
pub fn register_kernel_commands(router: &mut DaemonRouter, manager: Arc<DaemonKernelManager>) {
    let owner = Arc::downgrade(&manager);
    router.on_startup_with_router(move |_router, events| {
        if let Some(bridge) = crate::relay_bridge::DaemonRelayBridge::for_event_bus(&events) {
            bridge.attach_native_mailbox(owner.clone());
        }
    });
    // ------------------------------------------------------------------------
    // A. Native `flint_kernel_*` commands (12)
    // ------------------------------------------------------------------------
    {
        let mgr = Arc::clone(&manager);
        router.register("flint_kernel_list_presets", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                let workspace_path = value_str(req, &["workspacePath", "workspace_path"]);
                to_json_value(mgr.list_presets_for_workspace(workspace_path))
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("flint_kernel_open_session", move |params, events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req: OpenKernelSessionRequest = parse_native_admission(&params).await?;
                let summary = mgr.open_session(req, events).await?;
                to_json_value(summary)
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("flint_kernel_submit_turn", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req: KernelSubmitTurnRequest = parse_native_admission(&params).await?;
                mgr.submit_turn(&req.session_id, req.text, req.images)?;
                Ok(Value::Null)
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("flint_kernel_steer_turn", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req: KernelSubmitTurnRequest = parse_native_admission(&params).await?;
                let steering_id = mgr.steer_turn(&req.session_id, req.text, req.images)?;
                Ok(Value::String(steering_id))
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("flint_kernel_queue_follow_up", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req: KernelSubmitTurnRequest = parse_native_admission(&params).await?;
                let follow_up_id = mgr.queue_follow_up(&req.session_id, req.text, req.images)?;
                Ok(Value::String(follow_up_id))
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("flint_kernel_cancel_turn", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req: KernelSessionIdRequest = parse_request(&params)?;
                mgr.cancel_turn(&req.session_id)?;
                Ok(Value::Null)
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("flint_kernel_switch_preset", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req: KernelSwitchPresetRequest = parse_request(&params)?;
                let summary = mgr.switch_preset(&req.session_id, &req.preset_id).await?;
                to_json_value(summary)
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("flint_kernel_switch_model", move |params, events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req: KernelSwitchModelRequest = parse_request(&params)?;
                let summary = mgr
                    .switch_model_with_events(&req.session_id, &req.model_id, Some(&events))
                    .await?;
                to_json_value(summary)
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("flint_kernel_get_tree", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req: KernelSessionIdRequest = parse_request(&params)?;
                let nodes = mgr.get_tree(&req.session_id).await?;
                to_json_value(nodes)
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("flint_kernel_switch_branch", move |params, events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req: KernelSwitchBranchRequest = parse_native_admission(&params).await?;
                let summary = mgr
                    .switch_branch_with_events(
                        &req.session_id,
                        &req.target_entry_id,
                        req.branch_summary,
                        Some(events),
                    )
                    .await?;
                to_json_value(summary)
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("flint_kernel_resolve_permission", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req: KernelResolvePermissionRequest = parse_request(&params)?;
                let resolved = mgr
                    .permission_broker
                    .resolve(&req.call_id, req.allow, req.reason);
                Ok(Value::Bool(resolved))
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("flint_kernel_list_sessions", move |_params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let sessions = mgr.list_sessions().await;
                to_json_value(sessions)
            }
        });
    }

    // ------------------------------------------------------------------------
    // B. FlowChat Dialog Execution & Turn Control
    // ------------------------------------------------------------------------
    {
        let mgr = Arc::clone(&manager);
        router.register("start_dialog_turn", move |params, events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                require_native_execution_scope(req).await?;
                let session_id = value_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?
                    .to_string();
                validate_session_id(&session_id)?;
                if session_id.starts_with("acp:")
                    || value_str(req, &["agentType", "agent_type"])
                        .is_some_and(|agent| agent.starts_with("acp:"))
                {
                    return Err(format!(
                        "Session '{session_id}' is an ACP session and must not be dispatched to built-in start_dialog_turn"
                    ));
                }

                let (user_input, images) = dialog_prompt(req)?;

                // Prefer explicit execution root (`workspacePath`, e.g. worktree)
                // over project ownership root (`projectWorkspacePath`).
                let workspace_path = value_str(
                    req,
                    &[
                        "workspacePath",
                        "workspace_path",
                        "projectWorkspacePath",
                        "project_workspace_path",
                    ],
                )
                .map(ToString::to_string);
                let workspace_id =
                    value_str(req, &["workspaceId", "workspace_id"]).map(ToString::to_string);
                let remote_connection_id =
                    value_str(req, &["remoteConnectionId", "remote_connection_id"])
                        .map(ToString::to_string);
                let original_user_input = req.get("originalUserInput").or_else(|| req.get("original_user_input"))
                    .map(crate::sessions::readable_user_content).filter(|s| !s.trim().is_empty());
                let mut user_message_metadata = req
                    .get("userMessageMetadata")
                    .or_else(|| req.get("user_message_metadata"))
                    .filter(|m| m.is_object())
                    .cloned();
                if !images.is_empty() {
                    let meta = user_message_metadata.get_or_insert_with(|| json!({}));
                    if !meta["images"].as_array().is_some_and(|a| !a.is_empty()) {
                        meta["images"] = Value::Array(images.iter().filter_map(|p| {
                            let url = p["image_url"].as_str().or_else(|| p.pointer("/image_url/url")?.as_str())?;
                            Some(json!({ "data_url": url }))
                        }).collect());
                    }
                }

                let explicit_preset = user_message_metadata
                    .as_ref()
                    .and_then(|m| value_str(m, &["kernelPreset", "kernel_preset"]))
                    .map(map_agent_type_to_preset)
                    .or_else(|| {
                        value_str(req, &["presetId", "preset_id"]).map(map_agent_type_to_preset)
                    });
                let preset_override = if let Some(explicit) = explicit_preset {
                    Some(explicit)
                } else if let Some(agent_type) = value_str(req, &["agentType", "agent_type"]) {
                    let mapped = map_agent_type_to_preset(agent_type);
                    // 前端发消息时默认携带通用 `agentType: "Standard"` / `"Claw"`；
                    // 若用户此前已通过 `flint_kernel_switch_preset` 切换到其他内置模式（如 `freehand`/`plan`/`code`），
                    // 绝不能在每轮发消息时被默认 `"standard"` 静默覆盖，防止每轮发生 `freehand <-> standard` 乒乓重置。
                    let preserve_existing_non_standard = mapped == "standard"
                        && mgr
                            .active_or_selected_preset(&session_id)
                            .await
                            .is_some_and(|existing| existing != "standard");
                    if preserve_existing_non_standard {
                        None
                    } else {
                        Some(mapped)
                    }
                } else {
                    None
                };

                let model_id = value_str(req, &["modelId", "model_id", "modelName", "model_name"])
                    .map(ToString::to_string);
                let turn_id = value_str(req, &["turnId", "turn_id"]).map(ToString::to_string);

                // Resolve the catalog identity once, at kernel admission (including hot reopen).
                let assistant_id = value_str(req, &["assistantId", "assistant_id"]).map(str::to_owned);
                let is_assistant_workspace = value_bool(req, &["isAssistantWorkspace", "is_assistant_workspace"]);
                let inject_chief_context = value_bool(req, &["injectChiefContext", "inject_chief_context"]);

                let open_req = OpenKernelSessionRequest {
                    session_id: session_id.clone(),
                    workspace_path: workspace_path.clone(),
                    workspace_id: workspace_id.clone(),
                    remote_connection_id: remote_connection_id.clone(),
                    preset_id: preset_override,
                    model_id,
                    reasoning_effort: None,
                    service_tier: None,
                    permission_policy: None,
                    assistant_id,
                    is_assistant_workspace,
                    inject_chief_context,
                    legacy_session_dir: None,
                };
                mgr.open_session(open_req, events).await?;

                mgr.prepare_turn_context(
                    &session_id,
                    TurnStartMetadata {
                        user_input: user_input.clone(),
                        original_user_input,
                        user_message_metadata,
                        workspace_path,
                        workspace_id,
                        remote_connection_id,
                    },
                );
                mgr.submit_turn_with_id(&session_id, turn_id, user_input, images)?;

                Ok(json!({
                    "success": true,
                    "message": "Dialog turn started (flint-kernel)",
                }))
            }
        });
    }

    for command in ["cancel_dialog_turn", "interrupt_dialog_turn"] {
        let mgr = Arc::clone(&manager);
        router.register(command, move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                let sid = value_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?;
                mgr.deny_if_collab_session(sid)?;
                let turn = value_str(
                    req,
                    &["dialogTurnId", "dialog_turn_id", "turnId", "turn_id"],
                )
                .filter(|s| !s.trim().is_empty())
                .ok_or("Missing dialogTurnId; use cancel_session for a session-wide stop")?;
                let status = if let Some(bridge) = mgr.bridges.get(sid) {
                    bridge.cancel_if_current(turn, || {
                        mgr.permission_broker
                            .clear_active_turn_mode(sid, Some(turn));
                        mgr.permission_broker
                            .cancel_session_pending(sid, "cancelled by user");
                        mgr.user_input_broker.cancel_session_pending(sid);
                    })
                } else if let Some(acp) = mgr.session_store.get_acp_bridge() {
                    acp.cancel_dialog_turn(sid, turn).await?
                } else {
                    DialogCancelStatus::AlreadySettled
                };
                // A synthetic Idle or terminal event for a retired turn can race
                // a new admission. Only the owning executor emits lifecycle events.
                Ok(json!({"status": status, "dialogTurnId": turn}))
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("cancel_session", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                let session_id = value_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?;
                mgr.deny_if_collab_session(session_id)?;
                let mut active_turn_id = mgr.active_turn_id(session_id);
                let mut was_busy = mgr.is_session_busy(session_id);
                if mgr.has_session(session_id) {
                    let _ = mgr.cancel_turn(session_id);
                } else {
                    if let Some(acp_bridge) = mgr.session_store.get_acp_bridge() {
                        if active_turn_id.is_none() {
                            active_turn_id = acp_bridge
                                .acp_execution_snapshot(session_id)
                                .and_then(|snap| snap.projection.active_turn_id);
                        }
                        if acp_bridge.cancel_session(session_id).await.unwrap_or(false) {
                            was_busy = true;
                        }
                    }
                    mgr.permission_broker
                        .cancel_session_pending(session_id, "cancelled by user");
                    mgr.user_input_broker.cancel_session_pending(session_id);
                }
                Ok(json!({
                    "cancelled": was_busy,
                    "dialogTurnId": active_turn_id,
                }))
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("steer_dialog_turn", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                require_native_execution_scope(req).await?;
                let session_id = value_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?;
                let content = req
                    .get("content")
                    .or_else(|| req.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let images = extract_image_parts(req);
                if content.trim().is_empty() && images.is_empty() {
                    return Err("Steering content cannot be empty".to_string());
                }
                let steering_id = mgr.steer_turn(session_id, content, images)?;
                Ok(json!({
                    "success": true,
                    "steeringId": steering_id,
                }))
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("compact_session", move |params, events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                require_native_execution_scope(req).await?;
                let session_id = value_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?
                    .to_string();
                let turn_id = value_str(req, &["turnId", "turn_id"]).map(ToString::to_string);
                if !mgr.has_session(&session_id) {
                    let meta = mgr.session_store.load_session_metadata(crate::sessions::SessionScope::from_value(req), &session_id).await?;
                    if crate::chat_ai::is_acp_session_id_prefix(&session_id) || meta.as_ref().is_some_and(|m| crate::chat_ai::is_acp_session_metadata(&session_id, m)) {
                        return Err("Native compaction is not supported for an external ACP session".into());
                    }
                    let open_req = OpenKernelSessionRequest {
                        session_id: session_id.clone(),
                        workspace_path: value_str(req, &["workspacePath", "workspace_path"])
                            .map(ToString::to_string)
                            .or_else(|| meta.as_ref().and_then(|m| m.project_workspace_path.clone().or_else(|| m.workspace_path.clone()))),
                        workspace_id: value_str(req, &["workspaceId", "workspace_id"])
                            .map(ToString::to_string).or_else(|| meta.as_ref()?.workspace_id.clone()),
                        remote_connection_id: value_str(
                            req,
                            &["remoteConnectionId", "remote_connection_id"],
                        )
                        .map(ToString::to_string).or_else(|| meta.as_ref()?.remote_connection_id.clone()),
                        ..NativeExecutionSelection::from_metadata(meta.as_ref()).open_fields()
                    };
                    mgr.open_session_inner(open_req, events, true, None).await?;
                }
                let (accepted_turn_id, already_applied) = mgr.compact_session(&session_id, turn_id)?;
                Ok(json!({
                    "success": true,
                    "message": if already_applied { "Compaction already applied" } else { "Compaction accepted" },
                    "alreadyApplied": already_applied,
                    "turnId": accepted_turn_id,
                }))
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("ensure_coordinator_session", move |params, events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                require_native_execution_scope(req).await?;
                let session_id = value_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?
                    .to_string();
                let open_req = OpenKernelSessionRequest {
                    session_id,
                    workspace_path: value_str(req, &["workspacePath", "workspace_path"])
                        .map(ToString::to_string),
                    workspace_id: value_str(req, &["workspaceId", "workspace_id"])
                        .map(ToString::to_string),
                    remote_connection_id: value_str(
                        req,
                        &["remoteConnectionId", "remote_connection_id"],
                    )
                    .map(ToString::to_string),
                    preset_id: value_str(req, &["presetId", "preset_id", "agentType", "agent_type"])
                        .map(map_agent_type_to_preset),
                    model_id: value_str(req, &["modelId", "model_id", "modelName", "model_name"])
                        .map(ToString::to_string),
                    reasoning_effort: value_str(
                        req,
                        &[
                            "reasoningEffort",
                            "reasoning_effort",
                            "reasoningPreset",
                            "reasoning_preset",
                        ],
                    )
                    .map(ToString::to_string),
                    service_tier: value_str(req, &["serviceTier", "service_tier"])
                        .map(ToString::to_string),
                    permission_policy: None,
                    assistant_id: value_str(req, &["assistantId", "assistant_id"])
                        .map(str::to_owned),
                    is_assistant_workspace: None,
                    inject_chief_context: None,
                    legacy_session_dir: None,
                };
                let summary = mgr.open_session(open_req, events).await?;
                to_json_value(summary)
            }
        });
    }

    // ------------------------------------------------------------------------
    // C. Tool Confirmation, Permissions & Interactive User Questions
    // ------------------------------------------------------------------------
    {
        let mgr = Arc::clone(&manager);
        router.register("confirm_tool_execution", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                let call_id = value_str(
                    req,
                    &[
                        "toolCallId",
                        "tool_call_id",
                        "callId",
                        "call_id",
                        "requestId",
                        "request_id",
                        "toolId",
                        "tool_id",
                    ],
                )
                .ok_or_else(|| "Missing 'toolCallId' / 'callId' / 'requestId' parameter".to_string())?;
                let always = value_bool(req, &["always", "remember"]).unwrap_or(false);
                let reply = if always { "always" } else { "once" };
                let resolved = mgr.permission_broker.resolve_with_reply(call_id, reply, None);
                Ok(json!({
                    "success": resolved,
                    "resolved": resolved,
                    "requestId": call_id,
                }))
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("reject_tool_execution", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                let call_id = value_str(
                    req,
                    &[
                        "toolCallId",
                        "tool_call_id",
                        "callId",
                        "call_id",
                        "requestId",
                        "request_id",
                        "toolId",
                        "tool_id",
                    ],
                )
                .ok_or_else(|| "Missing 'toolCallId' / 'callId' / 'requestId' parameter".to_string())?;
                let reason = value_str(req, &["reason", "feedback"]).map(ToString::to_string);
                let resolved = mgr.permission_broker.resolve(call_id, false, reason);
                Ok(json!({
                    "success": resolved,
                    "resolved": resolved,
                    "requestId": call_id,
                }))
            }
        });
    }

    for cmd in ["submit_user_answer", "submit_user_answers"] {
        let mgr = Arc::clone(&manager);
        router.register(cmd, move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                let tool_id = value_str(
                    req,
                    &["toolId", "tool_id", "callId", "call_id", "requestId", "request_id"],
                )
                .ok_or_else(|| "Missing 'toolId' parameter".to_string())?;
                let cancelled = value_bool(req, &["cancelled"]).unwrap_or(false);
                let raw_answers = req.get("answers").cloned().unwrap_or_else(|| json!({}));
                let answers: HashMap<String, Value> = raw_answers
                    .as_object()
                    .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
                    .unwrap_or_default();
                let mut resolved = mgr
                    .user_input_broker
                    .submit_answer(tool_id, answers, cancelled);
                if !resolved {
                    let uim = openbitfun_core::service::host_bridges::user_input_manager::get_user_input_manager();
                    resolved = if cancelled {
                        if let Some(sid) = value_str(req, &["sessionId", "session_id"]) {
                            uim.cancel_for_session(sid, tool_id).is_ok() || uim.cancel(tool_id)
                        } else {
                            uim.cancel(tool_id)
                        }
                    } else {
                        uim.send_answer(tool_id, raw_answers).is_ok()
                    };
                }
                Ok(json!({
                    "success": resolved,
                    "resolved": resolved,
                    "toolId": tool_id,
                }))
            }
        });
    }

    for cmd in [
        "respond_to_permission_request",
        "respond_permission",
        "respond_permission_batch",
    ] {
        let mgr = Arc::clone(&manager);
        router.register(cmd, move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                mgr.answer_permission(unwrap_request(&params), cmd == "respond_permission_batch")
            }
        });
    }

    for cmd in [
        "get_pending_permission_requests",
        "list_pending_permission_requests",
    ] {
        let mgr = Arc::clone(&manager);
        router.register(cmd, move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                let session_id = value_str(req, &["sessionId", "session_id"]);
                let list = mgr.permission_broker.pending_requests(session_id);
                Ok(Value::Array(list))
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("subscribe_permission_requests", move |params, events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                let session_id = value_str(req, &["sessionId", "session_id"]);
                mgr.permission_broker.replay_pending(session_id, &events);
                Ok(Value::Null)
            }
        });
    }

    for cmd in [
        "get_session_interaction_snapshot",
        "get_session_interaction_mailbox",
    ] {
        let mgr = Arc::clone(&manager);
        router.register(cmd, move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                let session_id = value_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?;
                Ok(mgr.interaction_snapshot(session_id))
            }
        });
    }

    // ------------------------------------------------------------------------
    // D. Session Model, Mode & Permission Policy Controls
    // ------------------------------------------------------------------------
    {
        let mgr = Arc::clone(&manager);
        router.register("update_session_model", move |params, events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                let session_id = value_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?;
                let model_name = value_str(req, &["modelName", "model_name", "modelId", "model_id"])
                    .ok_or_else(|| "Missing 'modelName' parameter".to_string())?;
                let reasoning_preset = req
                    .get("reasoningPreset")
                    .or_else(|| req.get("reasoning_preset"))
                    .map(|v| v.as_str().map(ToString::to_string));
                let routing_mode =
                    value_str(req, &["routingMode", "routing_mode"]).map(ToString::to_string);
                mgr.update_scoped_model_selection(
                    crate::sessions::SessionScope::from_value(req),
                    session_id,
                    model_name,
                    SelectionGuard::from_request(req),
                    reasoning_preset,
                    routing_mode,
                    None,
                    Some(&events),
                )
                .await
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("update_session_model_selection", move |params, events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                let session_id = value_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?;
                let sel_obj = req.get("selection").filter(|v| v.is_object()).unwrap_or(req);
                let model_id =
                    value_str(sel_obj, &["modelId", "model_id", "modelName", "model_name"])
                        .or_else(|| {
                            value_str(req, &["modelId", "model_id", "modelName", "model_name"])
                        })
                        .ok_or_else(|| "Missing 'modelId' parameter".to_string())?;
                let reasoning_preset = sel_obj
                    .get("reasoningPreset")
                    .or_else(|| sel_obj.get("reasoning_preset"))
                    .or_else(|| req.get("reasoningPreset"))
                    .or_else(|| req.get("reasoning_preset"))
                    .map(|v| v.as_str().map(ToString::to_string));
                let routing_mode = value_str(sel_obj, &["routingMode", "routing_mode"])
                    .or_else(|| value_str(req, &["routingMode", "routing_mode"]))
                    .map(ToString::to_string);
                mgr.update_scoped_model_selection(
                    crate::sessions::SessionScope::from_value(req),
                    session_id,
                    model_id,
                    SelectionGuard::from_request(req),
                    reasoning_preset,
                    routing_mode,
                    None,
                    Some(&events),
                )
                .await
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("update_session_mode", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                let session_id = value_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?;
                let mode_id =
                    value_str(req, &["modeId", "mode_id", "presetId", "preset_id", "agentType"])
                        .ok_or_else(|| "Missing 'modeId' parameter".to_string())?;
                mgr.update_session_mode_in_scope(
                    crate::sessions::SessionScope::from_value(req),
                    session_id,
                    mode_id,
                )
                .await
            }
        });
    }

    for cmd in ["set_session_permission_mode", "update_session_permission_mode"] {
        let mgr = Arc::clone(&manager);
        router.register(cmd, move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                let session_id = value_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?;
                let raw_mode = req.get("mode").and_then(Value::as_str).map(str::trim);
                let mode = match raw_mode {
                    None | Some("") => None,
                    Some(v) => Some(
                        DaemonPermissionMode::parse(v)
                            .ok_or_else(|| format!("unsupported permission mode: {v}"))?,
                    ),
                };
                mgr.permission_broker.set_session_mode(session_id, mode);
                mgr.sync_acp_session_permission_mode(session_id, mode);

                let workspace_id = value_str(req, &["workspaceId", "workspace_id"]);
                let workspace_path = value_str(req, &["workspacePath", "workspace_path"]);
                let remote_connection_id =
                    value_str(req, &["remoteConnectionId", "remote_connection_id"]);
                let remote_ssh_host = value_str(req, &["remoteSshHost", "remote_ssh_host"]);
                mgr.persist_session_permission_mode(
                    session_id,
                    workspace_id,
                    workspace_path,
                    remote_connection_id,
                    remote_ssh_host,
                    mode,
                )
                .await?;

                let turn_id = value_str(req, &["turnId", "turn_id"]);
                if let Some(tid) = turn_id {
                    mgr.permission_broker
                        .clear_active_turn_mode(session_id, Some(tid));
                    if let Some(bridge) = mgr.acp_bridge.lock().ok().and_then(|slot| slot.clone()) {
                        bridge.set_user_turn_mode(session_id, tid, None);
                    }
                }
                to_json_value(mgr.permission_mode_response(session_id, turn_id))
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("update_active_turn_permission_mode", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                let session_id = value_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?;
                let turn_id = value_str(req, &["turnId", "turn_id"])
                    .ok_or_else(|| "Missing 'turnId' parameter".to_string())?;
                let raw_mode = req.get("mode").and_then(Value::as_str).map(str::trim);
                let mode = match raw_mode {
                    None | Some("") => None,
                    Some(v) => Some(
                        DaemonPermissionMode::parse(v)
                            .ok_or_else(|| format!("unsupported permission mode: {v}"))?,
                    ),
                };
                mgr.permission_broker
                    .set_active_turn_mode(session_id, turn_id, mode);
                if let Some(bridge) = mgr.acp_bridge.lock().ok().and_then(|slot| slot.clone()) {
                    bridge.set_user_turn_mode(session_id, turn_id, crate::acp_bridge::map_daemon_permission_mode_to_acp(mode));
                }
                to_json_value(SessionPermissionModeResponse {
                    mode: mgr.permission_broker.session_mode(session_id),
                    turn_mode: mgr.permission_broker.active_turn_mode(session_id, turn_id),
                    active_turn_id: Some(turn_id.to_string()),
                })
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("get_session_permission_mode", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                let session_id = value_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?;
                let turn_id = value_str(req, &["turnId", "turn_id"]);
                let workspace_id = value_str(req, &["workspaceId", "workspace_id"]);
                let workspace_path = value_str(req, &["workspacePath", "workspace_path"]);
                let remote_connection_id =
                    value_str(req, &["remoteConnectionId", "remote_connection_id"]);
                let remote_ssh_host = value_str(req, &["remoteSshHost", "remote_ssh_host"]);

                let effective_mode = match mgr.permission_broker.session_mode(session_id) {
                    Some(mode) => Some(mode),
                    None => {
                        let persisted = mgr
                            .read_persisted_session_permission_mode(
                                session_id,
                                workspace_id,
                                workspace_path,
                                remote_connection_id,
                                remote_ssh_host,
                            )
                            .await;
                        if let Some(mode) = persisted {
                            mgr.permission_broker.set_session_mode(session_id, Some(mode));
                        }
                        persisted
                    }
                };
                if let Some(mode) = effective_mode {
                    mgr.sync_acp_session_permission_mode(session_id, Some(mode));
                }

                to_json_value(mgr.permission_mode_response(session_id, turn_id))
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("grant_session_permission", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                let session_id = value_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?;
                let tool_name =
                    value_str(req, &["toolName", "tool_name", "action", "tool"]).unwrap_or("*");
                let resource_pattern = value_str(
                    req,
                    &["resourcePattern", "resource_pattern", "pattern", "resource"],
                )
                .map(ToString::to_string);
                let allow = value_bool(req, &["allow"]).unwrap_or(true);
                let grant = mgr.permission_broker.grant_permission(
                    session_id,
                    tool_name,
                    resource_pattern,
                    allow,
                );
                to_json_value(grant)
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("revoke_session_permission", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                let session_id = value_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?;
                let grant_id = value_str(req, &["grantId", "grant_id", "id"]);
                let tool_name = value_str(req, &["toolName", "tool_name", "action", "tool"]);
                let resource_pattern = value_str(
                    req,
                    &["resourcePattern", "resource_pattern", "pattern", "resource"],
                );
                let revoked = mgr.permission_broker.revoke_permission(
                    session_id,
                    grant_id,
                    tool_name,
                    resource_pattern,
                );
                Ok(json!({
                    "sessionId": session_id,
                    "revoked": revoked,
                }))
            }
        });
    }

    {
        let mgr = Arc::clone(&manager);
        router.register("list_session_permissions", move |params, _events| {
            let mgr = Arc::clone(&mgr);
            async move {
                let req = unwrap_request(&params);
                let session_id = value_str(req, &["sessionId", "session_id"])
                    .ok_or_else(|| "Missing 'sessionId' parameter".to_string())?;
                let mode = mgr.permission_broker.session_mode(session_id);
                let grants = mgr.permission_broker.list_grants(session_id);
                Ok(json!({
                    "sessionId": session_id,
                    "mode": mode,
                    "grants": grants,
                }))
            }
        });
    }
}


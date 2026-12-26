use super::*;

// ============================================================================
// 5. DaemonKernelManager & Wire DTOs
// ============================================================================

/// Maps canonical FlowChat `agentType` / `modeId` strings onto `flint-harness` preset IDs.
///
/// The user-facing builtin registry is the six full-scenario core modes (`standard`, `plan`,
/// `research`, `review`, `autopilot`, `freehand`). Retired modes map smoothly so old sessions
/// and saved configs never break: `verify` -> `autopilot` (verification gate was absorbed),
/// `code`/`ptc`/`debug`/`swarm`/`orchestrate`/`orchestrator`/`creator` -> `standard`.
/// Keep this table 100% aligned with `resolveKernelPresetIdFromMode` (TS) and
/// `custom.rs`'s legacy `basePreset` mapping.
pub fn map_agent_type_to_preset(agent_type: &str) -> String {
    let trimmed = agent_type.trim();
    let lower = trimmed.to_ascii_lowercase();

    if let Some(slug) = lower
        .strip_prefix("kernel:")
        .or_else(|| lower.strip_prefix("flint:"))
    {
        let clean = slug.trim();
        return if clean.is_empty() {
            "standard".to_string()
        } else {
            normalize_retired_preset(clean)
        };
    }

    normalize_retired_preset(&lower)
}

/// Normalizes one preset slug onto the six core builtin modes, passing custom preset IDs
/// through untouched.
fn normalize_retired_preset(slug: &str) -> String {
    match slug {
        "" | "standard" | "claw" | "flint" | "builtin" | "kernel" | "agentic" | "chat" => {
            "standard".to_string()
        }
        "plan" | "architect" => "plan".to_string(),
        "autopilot" | "goal" | "verify" => "autopilot".to_string(),
        "freehand" => "freehand".to_string(),
        "research" => "research".to_string(),
        "review" => "review".to_string(),
        // Retired modes map onto their absorbing core mode.
        "code" | "ptc" | "debug" | "swarm" | "orchestrate" | "orchestrator" | "creator" => {
            "standard".to_string()
        }
        _ => slug.to_string(),
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenKernelSessionRequest {
    #[serde(alias = "session_id")]
    pub session_id: String,
    #[serde(default, alias = "workspace_path")]
    pub workspace_path: Option<String>,
    #[serde(default, alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default, alias = "remote_connection_id")]
    pub remote_connection_id: Option<String>,
    #[serde(default, alias = "preset_id")]
    pub preset_id: Option<String>,
    #[serde(default, alias = "model_id")]
    pub model_id: Option<String>,
    #[serde(
        default,
        alias = "reasoning_effort",
        alias = "reasoningPreset",
        alias = "reasoning_preset"
    )]
    pub reasoning_effort: Option<String>,
    #[serde(default, alias = "service_tier")]
    pub service_tier: Option<String>,
    #[serde(default, alias = "permission_policy")]
    pub permission_policy: Option<String>,
    #[serde(default, alias = "assistant_id")]
    pub assistant_id: Option<String>,
    #[serde(default, alias = "is_assistant_workspace")]
    pub is_assistant_workspace: Option<bool>,
    #[serde(default, alias = "inject_chief_context")]
    pub inject_chief_context: Option<bool>,
    #[serde(default, alias = "legacy_session_dir")]
    pub legacy_session_dir: Option<String>,
}

#[derive(Default)]
pub(super) struct KernelAssistantContext {
    pub(super) id: Option<String>,
    pub(super) root: Option<String>,
    assistant_kind_hint: Option<bool>,
    pub(super) chief: bool,
}

impl KernelAssistantContext {
    /// A preset captures its Memory2ExtensionConfig at mount time. Return true
    /// when a live session needs that view remounted, even for the same preset.
    pub(super) fn assistant_cwd(&self, cwd: &Path) -> bool {
        match self.root.as_deref() {
            Some(root) => self.assistant_kind_hint != Some(false) && cwd.starts_with(root),
            None => self.assistant_kind_hint == Some(true),
        }
    }

    fn apply_memory(&self, cfg: &mut KernelConfig) -> bool {
        let mut changed = false;
        for (key, value) in [
            ("assistant_id", self.id.as_ref()),
            ("assistant_root", self.root.as_ref()),
        ] {
            if let Some(value) = value {
                if cfg.metadata.get(key) != Some(value) {
                    cfg.metadata.insert(key.into(), value.clone());
                    changed = true;
                }
            }
        }
        if self.assistant_cwd(&cfg.workdir) {
            changed |= cfg
                .metadata
                .insert("is_assistant_workspace".into(), "true".into())
                .as_deref()
                != Some("true");
        } else if self.root.is_some() {
            changed |= cfg.metadata.remove("is_assistant_workspace").is_some();
        }
        changed
    }
}

/// The four native execution choices carried through admission, sidebar metadata
/// and cold recovery. Model ids are catalog selectors, not deployment names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NativeExecutionSelection {
    pub preset: String,
    pub model: Option<String>,
    pub reasoning: Option<String>,
    pub tier: Option<String>,
}

#[derive(Default)]
pub(crate) struct SelectionGuard<'a> {
    pub(crate) require_target: bool,
    pub(crate) model: Option<&'a str>,
    pub(crate) deployment: Option<&'a str>,
}

impl<'a> SelectionGuard<'a> {
    pub(super) fn from_request(req: &'a Value) -> Self {
        Self {
            require_target: false,
            model: value_str(req, &["expectedModelId", "expected_model_id"]),
            deployment: value_str(req, &["expectedDeploymentId", "expected_deployment_id"]),
        }
    }
}

impl NativeExecutionSelection {
    // Legacy concrete selectors are safe without the new binding. A legacy
    // symbolic selector with no binding must not inherit a former slot's effort.
    fn effort_owner(meta: Option<&crate::sessions::SessionMetadata>) -> Option<&str> {
        let meta = meta?;
        meta.custom_metadata
            .as_ref()
            .and_then(|m| m.get("reasoningModelId"))
            .and_then(Value::as_str)
            .or(Some(meta.model_name.as_str()))
    }

    pub(crate) fn from_metadata(meta: Option<&crate::sessions::SessionMetadata>) -> Self {
        let custom = |camel: &str, snake: &str| {
            let data = meta?.custom_metadata.as_ref()?;
            data.get(camel)
                .or_else(|| data.get(snake))?
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        };
        Self {
            preset: map_agent_type_to_preset(meta.map_or("standard", |m| &m.agent_type)),
            model: meta
                .map(|m| m.model_name.trim())
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            reasoning: custom("reasoningPreset", "reasoning_preset"),
            tier: custom("serviceTier", "service_tier"),
        }
    }

    pub(crate) fn open_fields(&self) -> OpenKernelSessionRequest {
        OpenKernelSessionRequest {
            preset_id: Some(self.preset.clone()),
            model_id: self.model.clone(),
            reasoning_effort: self.reasoning.clone(),
            service_tier: self.tier.clone(),
            ..Default::default()
        }
    }

    pub(super) fn applied(session: &KernelSession) -> Self {
        let cfg = session.config();
        Self {
            preset: session.preset_id().to_owned(),
            model: cfg.metadata.get("catalog_model_id").cloned(),
            reasoning: cfg.reasoning_effort.clone(),
            tier: cfg.service_tier.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KernelSessionSummary {
    pub session_id: String,
    pub preset_id: String,
    pub model: String,
    pub provider: String,
    pub active_leaf_id: Option<String>,
    pub entry_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SessionModelSelectionState {
    // Different projects may import the same session ID. A live kernel is
    // keyed by ID, so fail closed instead of installing another owner's values.
    #[serde(skip)]
    owner: Option<PathBuf>,
    model_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reasoning_preset: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    service_tier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    routing_mode: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SessionPermissionModeResponse {
    pub(super) mode: Option<DaemonPermissionMode>,
    pub(super) turn_mode: Option<DaemonPermissionMode>,
    pub(super) active_turn_id: Option<String>,
}

pub(super) const MAX_IDLE_CACHED_SESSIONS: usize = 32;
pub(super) const RECENT_REPLAY_JOURNALS: usize = 16;

/// Producers pin their own stream. Only a small reconnect window is pinned
/// beyond those producers (including independently spawned child sessions).
/// Retiring the whole journal frees its buffers AND its cursor tombstone.
/// A new journal gets a new stream_id, so old cursors cannot alias it.
pub(super) struct KernelJournalDirectory {
    pub(super) known: HashMap<String, Weak<SessionEventJournal>>,
    recent: BoundedLruMap<String, Arc<SessionEventJournal>>,
}

impl KernelJournalDirectory {
    pub(super) fn new() -> Self {
        Self {
            known: HashMap::new(),
            recent: BoundedLruMap::new(RECENT_REPLAY_JOURNALS),
        }
    }

    pub(super) fn lookup(&self, sid: &str) -> Option<Arc<SessionEventJournal>> {
        self.known.get(sid).and_then(Weak::upgrade)
    }

    pub(super) fn acquire(&mut self, sid: &str) -> Arc<SessionEventJournal> {
        let journal = self.lookup(sid).unwrap_or_else(|| {
            // Sweep weak keys on cold access, never on token delivery.
            self.known.retain(|_, entry| entry.strong_count() != 0);
            let fresh = Arc::new(SessionEventJournal::new());
            self.known.insert(sid.to_owned(), Arc::downgrade(&fresh));
            fresh
        });
        self.recent.insert(sid.to_owned(), Arc::clone(&journal));
        journal
    }

    fn release_cached(&mut self, sid: &str) {
        self.recent.remove(sid);
        if self.lookup(sid).is_none() {
            self.known.remove(sid);
        }
    }
}

/// Descriptor for a host-injected Super-Agent / orchestration tool exposed inside
/// built-in `flint-kernel` sessions (e.g. `super_agent_*`, `memory_*`, `item_*`,
/// `job_*`, `worker_*`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationToolDef {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    #[serde(default)]
    pub eager: bool,
    #[serde(default)]
    pub concurrency_safe: bool,
}

struct OrchestrationKernelTool {
    def: OrchestrationToolDef,
    invoker: OrchestrationToolInvoker,
}

#[async_trait]
impl KernelTool for OrchestrationKernelTool {
    fn name(&self) -> &str {
        &self.def.name
    }

    fn description(&self) -> String {
        self.def.description.clone()
    }

    fn input_schema(&self) -> Value {
        self.def.input_schema.clone()
    }

    fn exposure(&self) -> ToolExposure {
        if self.def.eager {
            ToolExposure::Eager
        } else {
            ToolExposure::Deferred
        }
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        self.def.concurrency_safe
    }

    fn permission_intents(&self, input: &Value, ctx: &ToolCtx) -> Vec<PermissionIntent> {
        if let Some(intent) =
            flint_harness::extensions::Memory2Extension::mutation_intent(&self.def.name, input)
        {
            return vec![intent];
        }
        match self.def.name.as_str() {
            // Detached shell command execution MUST go through PermissionPort::authorize.
            "job_start" => {
                let command = input
                    .get("command")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let workdir = input
                    .get("cwd")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| ctx.config.workdir.to_string_lossy().into_owned());
                vec![PermissionIntent::ExecShell { command, workdir }]
            }
            // Side-effecting orchestration, worker, browser, Spark, and ledger mutations.
            "job_cancel"
            | "worker_start"
            | "worker_send"
            | "worker_stop"
            | "super_agent_dispatch"
            | "super_agent_reinforce"
            | "super_agent_handoff"
            | "super_agent_cancel_mission"
            | "super_agent_propose_workflow"
            | "super_agent_freeze_workflow_draft"
            | "super_agent_redo_mission"
            | "super_agent_send_back_mission"
            | "super_agent_dismiss_alert"
            | "super_agent_distill_cooldown"
            | "fingerprint_browser_launch"
            | "fingerprint_browser_stop"
            | "spark_invoke_tool"
            | "item_add"
            | "item_set"
            | "item_done"
            | "item_cancel"
            | "item_comment"
            | "board_post"
            | "new_chat" => {
                let detail = input
                    .get("title")
                    .or_else(|| input.get("prompt"))
                    .or_else(|| input.get("tool"))
                    .or_else(|| input.get("jobId"))
                    .or_else(|| input.get("missionId"))
                    .or_else(|| input.get("workerId"))
                    .or_else(|| input.get("profileId"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .chars()
                    .take(120)
                    .collect::<String>();
                let mut intents = vec![PermissionIntent::Custom {
                    action: self.def.name.clone(),
                    detail,
                }];
                // P0-02: Bind every verify-gate shell command to an explicit ExecShell
                // permission intent so command-level risk checks & read-only policies
                // inspect the actual commands before dispatch is authorized.
                if matches!(
                    self.def.name.as_str(),
                    "super_agent_dispatch" | "super_agent_propose_workflow"
                ) {
                    let default_workdir = input
                        .get("workspacePath")
                        .or_else(|| input.get("workspace_path"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                        .map(ToOwned::to_owned)
                        .unwrap_or_else(|| ctx.config.workdir.to_string_lossy().into_owned());
                    let push_verify_cmds = |obj: &serde_json::Map<String, Value>,
                                            fallback_wd: &str,
                                            out: &mut Vec<PermissionIntent>| {
                        let workdir = obj
                            .get("workspacePath")
                            .or_else(|| obj.get("workspace_path"))
                            .and_then(Value::as_str)
                            .filter(|s| !s.trim().is_empty())
                            .map(ToOwned::to_owned)
                            .unwrap_or_else(|| fallback_wd.to_owned());
                        let spec_cmds = obj
                            .get("verifySpec")
                            .or_else(|| obj.get("verify_spec"))
                            .and_then(Value::as_object)
                            .and_then(|spec| {
                                spec.get("checkCommands")
                                    .or_else(|| spec.get("check_commands"))
                            })
                            .and_then(Value::as_array);
                        let flat_cmds = obj
                            .get("checkCommands")
                            .or_else(|| obj.get("check_commands"))
                            .and_then(Value::as_array);
                        for arr in [spec_cmds, flat_cmds].into_iter().flatten() {
                            for item in arr {
                                if let Some(cmd) = item
                                    .as_str()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                {
                                    out.push(PermissionIntent::ExecShell {
                                        command: cmd.to_owned(),
                                        workdir: workdir.clone(),
                                    });
                                }
                            }
                        }
                    };
                    if let Some(root_obj) = input.as_object() {
                        push_verify_cmds(root_obj, &default_workdir, &mut intents);
                        if self.def.name == "super_agent_propose_workflow" {
                            if let Some(steps) = root_obj.get("steps").and_then(Value::as_array) {
                                for step in steps {
                                    if let Some(step_obj) = step.as_object() {
                                        push_verify_cmds(step_obj, &default_workdir, &mut intents);
                                    }
                                }
                            }
                        }
                    }
                }
                intents
            }
            _ => Vec::new(),
        }
    }

    async fn execute(
        &self,
        mut input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        // 兜底：模型调用 `job_start` 时若漏传或传空 `sessionId`，自动回填当前内置引擎会话 ID，
        // 消除 `missing required property sessionId` 报错。
        if self.def.name == "job_start" && !ctx.session_id.trim().is_empty() {
            if let Some(obj) = input.as_object_mut() {
                let missing_sid = obj
                    .get("sessionId")
                    .or_else(|| obj.get("session_id"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .is_none_or(str::is_empty);
                if missing_sid {
                    obj.insert("sessionId".to_string(), Value::String(ctx.session_id.clone()));
                }
            }
        }
        let workdir = Some(ctx.config.workdir.clone());
        let val = (self.invoker)(self.def.name.clone(), input, workdir, ctx.session_id.clone())
            .await
            .map_err(ToolError::Execution)?;
        let content_for_llm = match &val {
            Value::String(text) => text.clone(),
            other => serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string()),
        };
        Ok(ToolOutput {
            content_for_llm,
            structured_result: Some(val),
            ..Default::default()
        })
    }
}

const GENERATE_IMAGE_TOOL_NAME: &str = "generate_image";
const GENERATED_IMAGES_REL_DIR: &str = ".openbitfun/generated-images";

pub(super) struct GenerateImageKernelTool {
    pub(super) config_store: Arc<ConfigStore>,
}

impl GenerateImageKernelTool {
    fn extension_for(mime: &str) -> &'static str {
        match mime {
            "image/jpeg" => "jpg",
            "image/webp" => "webp",
            "image/gif" => "gif",
            _ => "png",
        }
    }

    fn requested_count(input: &Value) -> Result<Option<u32>, ToolError> {
        let max = openbitfun_core_types::MAX_IMAGES_PER_GENERATION_REQUEST;
        match input.get("n") {
            None | Some(Value::Null) => Ok(None),
            Some(value) => {
                let count = value
                    .as_u64()
                    .ok_or_else(|| ToolError::InvalidInput("n must be a positive integer".into()))?;
                if count == 0 || count > u64::from(max) {
                    return Err(ToolError::InvalidInput(format!(
                        "n must be between 1 and {max}"
                    )));
                }
                Ok(Some(count as u32))
            }
        }
    }

    async fn persist_image(
        ctx: &ToolCtx,
        image: &crate::chat_ai::image_service_probe::GeneratedImageAsset,
    ) -> Result<Value, ToolError> {
        let file_name = format!(
            "{}.{}",
            uuid::Uuid::new_v4(),
            Self::extension_for(image.mime)
        );
        let (target_path, display_path) = if ctx.ports.workspace.is_remote() {
            let root = ctx
                .ports
                .workspace
                .root_path()
                .to_string_lossy()
                .trim_end_matches('/')
                .to_string();
            let rel = format!("{GENERATED_IMAGES_REL_DIR}/{file_name}");
            let abs = if root.is_empty() {
                format!("/{rel}")
            } else {
                format!("{root}/{rel}")
            };
            (PathBuf::from(rel), abs)
        } else {
            let abs = ctx
                .ports
                .workspace
                .root_path()
                .join(".openbitfun")
                .join("generated-images")
                .join(&file_name);
            let display = abs.to_string_lossy().into_owned();
            (abs, display)
        };
        ctx.ports
            .workspace
            .write_file(&target_path, &image.bytes)
            .await
            .map_err(|err| {
                ToolError::Execution(format!(
                    "unable to write the generated image {display_path}: {err}"
                ))
            })?;
        Ok(json!({
            "path": display_path,
            "mime": image.mime,
            "bytes": image.bytes.len(),
        }))
    }
}

#[async_trait]
impl KernelTool for GenerateImageKernelTool {
    fn name(&self) -> &str {
        GENERATE_IMAGE_TOOL_NAME
    }

    fn description(&self) -> String {
        "Generate images from a text prompt using the image service selected in Settings > Image Generation. Use this whenever the user asks for a picture, illustration, icon, poster or any other generated image. Returns the saved file paths.".to_string()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "prompt": {
                    "type": "string",
                    "description": "What the image should show. Describe subject, style, composition and lighting."
                },
                "size": {
                    "type": "string",
                    "description": "Optional size override in the configured service's own syntax, such as 1024x1024. Omit to use the service default."
                },
                "n": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": openbitfun_core_types::MAX_IMAGES_PER_GENERATION_REQUEST,
                    "description": "Number of images to generate. Omit to use the service default."
                },
                "negative_prompt": {
                    "type": "string",
                    "description": "Optional content to avoid. Only honored by services that support it."
                },
                "service_id": {
                    "type": "string",
                    "description": "Optional image service id. Omit to use the default service."
                }
            },
            "required": ["prompt"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Eager
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        false
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let service = input
            .get("service_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("default");
        vec![PermissionIntent::Custom {
            action: "image.generate".into(),
            detail: format!("service:{service}"),
        }]
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        if ctx.cancel.is_cancelled() {
            return Err(ToolError::Cancelled);
        }
        let prompt = input
            .get("prompt")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .ok_or_else(|| ToolError::InvalidInput("prompt is required".into()))?;
        let n = Self::requested_count(&input)?;
        let size = input
            .get("size")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let negative_prompt = input
            .get("negative_prompt")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let service_id = input
            .get("service_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let outcome = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => return Err(ToolError::Cancelled),
            res = crate::chat_ai::image_service_probe::generate_from_config(
                &self.config_store,
                crate::chat_ai::image_service_probe::ImageGenerationCall {
                    service_id,
                    prompt,
                    size,
                    n,
                    negative_prompt,
                },
            ) => res.map_err(ToolError::Execution)?,
        };

        let mut persisted = Vec::with_capacity(outcome.images.len());
        for image in &outcome.images {
            let saved = tokio::select! {
                biased;
                _ = ctx.cancel.cancelled() => return Err(ToolError::Cancelled),
                res = Self::persist_image(ctx, image) => res?,
            };
            persisted.push(saved);
        }
        if persisted.is_empty() {
            return Err(ToolError::Execution(
                "Image generation returned no images".to_string(),
            ));
        }

        let paths: Vec<String> = persisted
            .iter()
            .filter_map(|item| item.get("path").and_then(Value::as_str).map(str::to_owned))
            .collect();
        let noun = if paths.len() == 1 { "image" } else { "images" };
        let summary = format!(
            "Generated {} {noun} with {} ({})",
            paths.len(),
            outcome.service_name,
            paths.join(", ")
        );
        let first_path = paths[0].clone();
        let first_mime = persisted[0]
            .get("mime")
            .and_then(Value::as_str)
            .unwrap_or("image/png")
            .to_string();
        let first_bytes = persisted[0]
            .get("bytes")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let structured = json!({
            "path": first_path,
            "paths": paths,
            "count": paths.len(),
            "service_id": outcome.service_id,
            "service": outcome.service_name,
            "dialect": outcome.dialect,
            "model": outcome.model,
            "mime_type": first_mime,
            "bytes": first_bytes,
            "summary": summary,
        });
        Ok(ToolOutput {
            content_for_llm: summary,
            structured_result: Some(structured),
            output_path: (!ctx.ports.workspace.is_remote()).then(|| PathBuf::from(&first_path)),
            ..Default::default()
        })
    }
}

/// Scoped kernel extension injecting live Chief-of-Staff orchestration context
/// (available L1 assistants, active missions/workers summary, and Chief rules)
/// into built-in `flint-kernel` sessions belonging to a Chief / Super-Agent workspace.
struct DaemonChiefContextExtension {
    prompt_fragment: String,
}

#[async_trait]
impl KernelExtension for DaemonChiefContextExtension {
    fn id(&self) -> &str {
        "flint-daemon-chief-context"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        if !self.prompt_fragment.trim().is_empty() {
            ctx.append_system_prompt(self.prompt_fragment.clone());
        }
        Ok(())
    }
}

/// 独立作用域的宿主会话上下文扩展：将助理人设（`IDENTITY.md`/`SOUL.md`/`USER.md`）、
/// 当前会话 ID 与非阻塞后台任务/工具使用纪律稳定追加至 System Prompt（Prompt Cache 友好），
/// 且在热切换 preset 时保持挂载不丢失。
struct DaemonSessionContextExtension {
    prompt_fragment: String,
}

#[async_trait]
impl KernelExtension for DaemonSessionContextExtension {
    fn id(&self) -> &str {
        "flint-daemon-session-context"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        if !self.prompt_fragment.trim().is_empty() {
            ctx.append_system_prompt(self.prompt_fragment.clone());
        }
        Ok(())
    }
}

/// Host-agnostic daemon manager owning live `flint-kernel` sessions, `HarnessRegistry`,
/// `DaemonModelCatalog`, and interactive permission/question brokers.
pub struct DaemonKernelManager {
    pub(super) base_dir: PathBuf,
    pub(super) sessions_root: PathBuf,
    cold_open: [Mutex<()>; 32],
    #[allow(dead_code)]
    pub(super) config_store: Arc<ConfigStore>,
    web_search_runtime: flint_harness::tools::web_search::WebSearchRuntime,
    pub(super) workspace_store: Arc<WorkspaceStore>,
    pub(super) session_store: Arc<SessionStore>,
    pub(super) catalog: Arc<DaemonModelCatalog>,
    pub(super) registry: Arc<HarnessRegistry>,
    pub(super) sessions: DashMap<String, Arc<Mutex<KernelSession>>>,
    pub(super) queues: DashMap<String, DualInputQueue>,
    pub(super) bridges: DashMap<String, Arc<DaemonEventBridge>>,
    pub(super) collab_contexts: DashMap<String, flint_harness::RoomExecutionContext>,
    pub(super) session_model_selections: DashMap<String, SessionModelSelectionState>,
    pub(super) session_mode_selections: DashMap<String, String>,
    pub(super) session_last_used: DashMap<String, u64>,
    access_seq: AtomicU64,
    pub(super) permission_broker: DaemonPermissionBroker,
    pub(super) user_input_broker: DaemonUserInputBroker,
    pub(super) event_journals: Arc<StdMutex<KernelJournalDirectory>>,
    pub(super) event_bus: Arc<StdMutex<Option<DaemonEventBus>>>,
    pub(super) token_usage_store: Arc<std::sync::OnceLock<Arc<AiToolsStore>>>,
    pub(super) extensions_store: StdMutex<Option<Arc<crate::extensions::ExtensionsStore>>>,
    pub(super) acp_bridge: StdMutex<Option<Arc<crate::acp_bridge::DaemonAcpBridge>>>,
    checkpoint_service: StdMutex<Arc<TurnCheckpointService>>,
    orchestration_hook: StdMutex<Option<(Vec<OrchestrationToolDef>, OrchestrationToolInvoker)>>,
    prompt_suggestion_hook: StdMutex<Option<PromptSuggestionHook>>,
    mcp_tool_scope: ScopeId,
    orchestration_tool_scope: ScopeId,
    image_tool_scope: ScopeId,
    chief_context_scope: ScopeId,
    session_context_scope: ScopeId,
}

pub(super) fn kernel_child_link_payload(info: &flint_harness::extensions::SubagentLinkInfo) -> Value {
    json!({
        "sessionId": info.child_session_id,
        "parentSessionId": info.parent_session_id,
        "parentDialogTurnId": info.parent_turn_id,
        "parentToolCallId": info.parent_tool_call_id,
        "agentType": info.agent_type,
        "modelId": info.model_id,
        "backgroundTaskId": info.background_task_id,
        // Existing consumers used these aliases; FlowChat requires the canonical fields above.
        "childSessionId": info.child_session_id,
        "parentTurnId": info.parent_turn_id,
        "toolCallId": info.parent_tool_call_id,
    })
}

pub(super) fn kernel_child_bridge(
    link: &flint_harness::extensions::SubagentLinkInfo,
    prompt: &str,
    publisher: RawEventPublisher,
    journal: Arc<SessionEventJournal>,
) -> DaemonEventBridge {
    let bridge =
        DaemonEventBridge::with_publisher_and_journal(&link.child_session_id, publisher, journal)
            .with_subagent_parent(SubagentParentInfo {
                tool_call_id: link.parent_tool_call_id.clone(),
                session_id: link.parent_session_id.clone(),
                dialog_turn_id: link.parent_turn_id.clone(),
            });
    bridge.set_next_turn_metadata(TurnStartMetadata {
        user_input: prompt.to_owned(),
        // Also travels through the replay journal and UI turn persistence,
        // even when a subscriber missed the initial link event.
        user_message_metadata: Some(json!({ "sessionRelationship": link.relationship() })),
        ..Default::default()
    });
    bridge
}

impl DaemonKernelManager {
    pub fn new(
        base_dir: PathBuf,
        config_store: Arc<ConfigStore>,
        workspace_store: Arc<WorkspaceStore>,
        session_store: Arc<SessionStore>,
    ) -> Self {
        let web_search_runtime = crate::chat_ai::web_search_runtime(Arc::clone(&config_store), &base_dir);
        let sessions_root = base_dir.join("kernel_sessions");
        let _ = session_store.kernel_sessions_root.set(sessions_root.clone());
        let checkpoint_service = Arc::new(TurnCheckpointService::new(
            base_dir.join("turn_checkpoints"),
        ));
        let catalog = Arc::new(DaemonModelCatalog::new(Arc::clone(&config_store)));
        let event_journals = Arc::new(StdMutex::new(KernelJournalDirectory::new()));
        let event_bus: Arc<StdMutex<Option<DaemonEventBus>>> = Arc::new(StdMutex::new(None));
        let token_usage_store = Arc::new(std::sync::OnceLock::new());
        let child_store = Arc::clone(&token_usage_store);
        let child_history = Arc::clone(&session_store);
        let sink_bus = Arc::clone(&event_bus);
        let sink_journals = Arc::clone(&event_journals);
        let child_sink_factory: flint_harness::extensions::ChildEventSinkFactory =
            Arc::new(move |link, prompt| {
                let maybe_bus = sink_bus
                    .lock()
                    .ok()
                    .and_then(|guard| guard.clone());
                let usage_bus = maybe_bus.clone();
                let publisher: RawEventPublisher = Arc::new(move |name, payload| {
                    if let Some(bus) = &maybe_bus { bus.emit(name, payload); }
                });
                let journal = sink_journals.lock().unwrap_or_else(|e| e.into_inner())
                    .acquire(&link.child_session_id);
                let mut bridge = kernel_child_bridge(link, prompt, publisher, journal)
                    .with_history_store(&child_history);
                if let Some(bus) = usage_bus {
                    bridge = bridge.with_usage_store(child_store.get(), bus);
                }
                Arc::new(bridge)
            });
        let link_bus = Arc::clone(&event_bus);
        let on_session_linked: flint_harness::extensions::SubagentLinkCallback =
            Arc::new(move |info| {
                if let Some(bus) = link_bus.lock().ok().and_then(|guard| guard.clone()) {
                    bus.emit(
                        "agentic://subagent-session-linked",
                        kernel_child_link_payload(&info),
                    );
                }
            });
        let model_override_config = Arc::clone(&config_store);
        let subagent_model_override: flint_harness::extensions::SubagentModelOverrideResolver =
            Arc::new(move |subagent_id: String| {
                let cfg = Arc::clone(&model_override_config);
                Box::pin(async move {
                    let exact_path =
                        format!("ai.agent_model_selections.subagents.builtin.{subagent_id}");
                    if let Ok(val) = cfg.get_path(Some(&exact_path)).await {
                        if let Some(label) = crate::extensions::extract_model_selection_label(&val)
                        {
                            return Some(label);
                        }
                    }
                    // Case-insensitive fallback over `ai.agent_model_selections.subagents.builtin`
                    if let Ok(Value::Object(map)) = cfg
                        .get_path(Some("ai.agent_model_selections.subagents.builtin"))
                        .await
                    {
                        for (k, v) in map {
                            if k.eq_ignore_ascii_case(&subagent_id) {
                                if let Some(label) =
                                    crate::extensions::extract_model_selection_label(&v)
                                {
                                    return Some(label);
                                }
                            }
                        }
                    }
                    None
                })
            });
        let max_subagent_concurrency = std::fs::read_to_string(config_store.path())
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .and_then(|root| {
                root.pointer("/ai/subagent_max_concurrency")
                    .and_then(Value::as_u64)
            })
            .map(|v| (v.clamp(1, 16)) as usize)
            .unwrap_or(4);
        let registry = Arc::new(HarnessRegistry::with_standard_options(
            StandardPresetOptions {
                model_catalog: Some(catalog.clone()),
                spark_manager: None,
                mcp_invoker: None,
                inject_chief_context: false,
                max_subagent_concurrency,
                subagent_child_event_sink_factory: Some(child_sink_factory),
                subagent_on_session_linked: Some(on_session_linked),
                subagent_model_override: Some(subagent_model_override),
            },
        ));
        Self {
            base_dir,
            cold_open: std::array::from_fn(|_| Mutex::new(())),
            sessions_root,
            config_store,
            web_search_runtime,
            workspace_store,
            session_store,
            catalog,
            registry,
            sessions: DashMap::new(),
            queues: DashMap::new(),
            bridges: DashMap::new(),
            collab_contexts: DashMap::new(),
            session_model_selections: DashMap::new(),
            session_mode_selections: DashMap::new(),
            session_last_used: DashMap::new(),
            access_seq: AtomicU64::new(1),
            permission_broker: DaemonPermissionBroker::new(),
            user_input_broker: DaemonUserInputBroker::new(),
            event_journals,
            event_bus,
            token_usage_store,
            extensions_store: StdMutex::new(None),
            acp_bridge: StdMutex::new(None),
            checkpoint_service: StdMutex::new(checkpoint_service),
            orchestration_hook: StdMutex::new(None),
            prompt_suggestion_hook: StdMutex::new(None),
            mcp_tool_scope: ScopeId::new(),
            orchestration_tool_scope: ScopeId::new(),
            image_tool_scope: ScopeId::new(),
            chief_context_scope: ScopeId::new(),
            session_context_scope: ScopeId::new(),
        }
    }

    pub fn attach_token_usage_store(&self, store: Arc<AiToolsStore>) {
        self.token_usage_store.get_or_init(|| store);
    }

    pub fn attach_event_bus(&self, events: DaemonEventBus) {
        if let Ok(mut slot) = self.event_bus.lock() {
            *slot = Some(events);
        }
    }

    pub fn checkpoint_service(&self) -> Arc<TurnCheckpointService> {
        self.checkpoint_service
            .lock()
            .map(|guard| Arc::clone(&guard))
            .unwrap_or_else(|poisoned| Arc::clone(&poisoned.into_inner()))
    }

    pub fn attach_checkpoint_service(&self, service: Arc<TurnCheckpointService>) {
        if let Ok(mut slot) = self.checkpoint_service.lock() {
            *slot = service;
        }
    }

    /// Attaches a pluggable Super-Agent / orchestration tool invoker exposing
    /// `super_agent_*` / `memory_*` / `item_*` / `job_*` / `worker_*` tools to
    /// built-in `flint-kernel` sessions.
    pub fn attach_orchestration_invoker(
        &self,
        tool_defs: Vec<OrchestrationToolDef>,
        invoker: OrchestrationToolInvoker,
    ) {
        if let Ok(mut slot) = self.orchestration_hook.lock() {
            *slot = Some((tool_defs, invoker));
        }
    }

    pub fn has_orchestration_invoker(&self) -> bool {
        self.orchestration_hook
            .lock()
            .ok()
            .is_some_and(|slot| slot.is_some())
    }

    pub fn attach_prompt_suggestion_hook(&self, hook: PromptSuggestionHook) {
        if let Ok(mut slot) = self.prompt_suggestion_hook.lock() {
            *slot = Some(hook);
        }
    }

    fn is_readonly_preset(registry: &HarnessRegistry, preset_id: &str) -> bool {
        if matches!(
            preset_id,
            "research" | "review" | "plan" | "collab_readonly"
        ) {
            return true;
        }
        registry
            .get(preset_id)
            .is_some_and(|preset| preset.info().readonly)
    }

    async fn sync_image_generation_tool_into_session(
        config_store: &Arc<ConfigStore>,
        registry: &HarnessRegistry,
        scope: ScopeId,
        session: &mut KernelSession,
    ) {
        let should_register = !Self::is_readonly_preset(registry, session.preset_id())
            && crate::chat_ai::image_service_probe::has_enabled_image_service(config_store).await;
        let already_registered = session.tools().get(GENERATE_IMAGE_TOOL_NAME).is_some();
        if should_register == already_registered {
            return;
        }
        session.tools().unregister_scope(scope);
        if should_register {
            session.tools().register(
                scope,
                Arc::new(GenerateImageKernelTool {
                    config_store: Arc::clone(config_store),
                }),
            );
        }
    }

    fn sync_orchestration_tools_into_session(
        hook: &Option<(Vec<OrchestrationToolDef>, OrchestrationToolInvoker)>,
        scope: ScopeId,
        session: &mut KernelSession,
    ) {
        session.tools().unregister_scope(scope);
        let Some((defs, invoker)) = hook.as_ref() else {
            return;
        };
        for def in defs {
            if session.preset_id() == "research"
                && flint_harness::extensions::Memory2Extension::canonical_tool(&def.name).is_some()
            {
                continue;
            }
            if def.name.trim().is_empty() {
                continue;
            }
            session.tools().register(
                scope,
                Arc::new(OrchestrationKernelTool {
                    def: def.clone(),
                    invoker: Arc::clone(invoker),
                }),
            );
        }
    }

    /// 构建与 ACP 对齐的内置引擎稳定会话上下文（助理人设 + 当前会话 ID + 非阻塞后台任务与工具纪律）。
    /// 放在独立 `session_context_scope` 的 System Prompt 尾部，保证多轮 Prompt Cache 前缀稳定且不随 preset 切换丢失。
    async fn build_session_system_context(
        &self,
        session_id: &str,
        assistant: &KernelAssistantContext,
        workspace_dir: &Path,
        is_remote: bool,
        is_subagent: bool,
    ) -> Option<String> {
        if is_remote || is_subagent {
            return None;
        }
        let mut sections: Vec<String> = Vec::new();

        // 1. 助理工作区人设（IDENTITY.md / SOUL.md / USER.md），与 acp_bridge.rs 保持一致。
        let persona_root = assistant
            .root
            .as_deref()
            .map(PathBuf::from)
            .or_else(|| assistant.assistant_cwd(workspace_dir).then(|| workspace_dir.to_path_buf()));
        if let Some(root) = persona_root {
            match openbitfun_core::service::build_workspace_persona_prompt(&root).await {
                Ok(Some(persona)) => {
                    sections.push(format!(
                        "{persona}\n\n\
                         IMPORTANT: You are operating as this Flint assistant inside `{}`.\n\
                         Adopt the name, persona, tone, boundaries, and user preferences defined in \
                         `IDENTITY.md`, `SOUL.md`, and `USER.md` above when interacting with the user.",
                        root.display()
                    ));
                }
                Ok(None) => {}
                Err(error) => {
                    log::warn!(
                        "Failed to build kernel assistant persona prompt: path={} error={}",
                        root.display(),
                        error
                    );
                }
            }
        }

        // 2. 当前会话 ID、非阻塞后台任务规范与关键工具纪律。
        if !session_id.trim().is_empty() {
            sections.push(format!(
                "## Non-Blocking Background Jobs & Tool Discipline (Flint Host Managed)\n\n\
                 Current Flint Session ID: `{session_id}`\n\n\
                 - For any shell command likely to take >15–20 seconds (builds, remote syncs, test suites, \
                 benchmarks, long crawlers/scrapes), do NOT block this turn with `ExecCommand` or synchronous \
                 `sleep` polling. Call `job_start` (passing `sessionId=\"{session_id}\"`, a concise `title`, \
                 the shell `command`, optional `cwd`, and optional `onCompletePrompt`), then finish your turn \
                 immediately with a brief status note. Flint wakes this session automatically on completion.\n\
                 - Inspect deferred tools with `GetToolSpec` once before invoking `CallDeferredTool` rather than \
                 guessing argument names. Before running Slipwing `workflow_run` scripts, consult `workflow_guide` \
                 instead of guessing nonexistent helper methods.\n\
                 - Do not dump large raw base64 payloads into terminal stdout or chat replies; write binary/image \
                 artifacts to workspace files and reference their paths."
            ));
        }

        if sections.is_empty() {
            None
        } else {
            Some(sections.join("\n\n"))
        }
    }

    /// Builds live L2 Chief-of-Staff system context (available L1 assistants, active
    /// missions/workers summary, and Chief rules) for Chief / Super-Agent workspaces.
    pub async fn build_chief_system_context(&self) -> Option<String> {
        let mut sections: Vec<String> = Vec::new();

        // 1. Live Super-Agent ledger snapshot (prefer daemon `base_dir`, fallback to product store).
        let db_path = self.base_dir.join("flint_super_agent.db");
        let ledger_prompt = tokio::task::spawn_blocking(move || {
            let store = if db_path.is_file() {
                Some(flint_super_agent::SuperAgentStore::at(&db_path))
            } else {
                None
            }
            .or_else(|| flint_super_agent::SuperAgentStore::product().ok())?;

            let profiles = store.list_assistant_profiles().ok()?;
            let pool_stats = store.global_pool_stats().ok()?;
            let active_missions = store.list_missions(false).ok()?;
            let pending_approvals = store
                .list_approvals(Some(flint_super_agent::ApprovalStatus::Pending))
                .ok()?;
            let active_alerts = store
                .list_alerts(Some(flint_super_agent::ProactiveAlertStatus::Active))
                .ok()?;
            let rendered = flint_super_agent::build_chief_orchestration_prompt(
                &profiles,
                &pool_stats,
                &active_missions,
                &pending_approvals,
                &active_alerts,
            );
            let trimmed = rendered.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(rendered)
            }
        })
        .await
        .ok()
        .flatten();
        if let Some(prompt) = ledger_prompt {
            sections.push(prompt);
        }

        // 2. Registered L1 assistant roster from `WorkspaceStore`.
        let assistants = self.workspace_store.get_assistant_workspaces().await;
        let mut l1_lines: Vec<String> = assistants
            .iter()
            .filter(|ws| {
                !ws.tags
                    .iter()
                    .any(|t| t.eq_ignore_ascii_case(flint_super_agent::DEFAULT_CHIEF_ID))
                    && !ws
                        .assistant_id
                        .as_deref()
                        .is_some_and(|a| a.eq_ignore_ascii_case(flint_super_agent::DEFAULT_CHIEF_ID))
            })
            .map(|ws| {
                let id = ws.assistant_id.as_deref().unwrap_or(&ws.id);
                let desc = ws
                    .description
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("General assistant workspace");
                format!("- `{}` ({id}): {desc}; workspace: `{}`", ws.name, ws.root_path)
            })
            .collect();
        // Keep the chief's prefix independent of workspace access order.
        l1_lines.sort_unstable();
        if !l1_lines.is_empty() {
            sections.push(format!(
                "### Available L1 Assistants\n{}",
                l1_lines.join("\n")
            ));
        }

        // 3. Core Chief-of-Staff delegation rules.
        sections.push(
            "### Chief-of-Staff Orchestration Rules\n\
             - You are operating in the Chief-of-Staff (L2) workspace. Coordinate work across L1 assistants rather than duplicating specialist effort.\n\
             - Check prior assistant sessions (`super_agent_list_sessions`) before delegating so ongoing threads can be continued when relevant.\n\
             - Use `super_agent_dispatch` for direct delegation, `super_agent_propose_workflow` for multi-step plans needing visual review, and `super_agent_overview` to inspect active missions, workers, and pending approvals."
                .to_string(),
        );

        Some(sections.join("\n\n"))
    }

    /// Emits `agentic://subagent-session-linked` linking a spawned child subagent session
    /// with its parent session and tool call.
    pub fn emit_subagent_session_linked(
        &self,
        events: &DaemonEventBus,
        parent_session_id: &str,
        child_session_id: &str,
        tool_call_id: Option<&str>,
        agent_type: &str,
    ) {
        let parent_dialog_turn_id = self
            .active_turn_id(parent_session_id)
            .unwrap_or_default();
        let subagent_dialog_turn_id = format!("subturn_{child_session_id}");
        let parent_tool_call_id = tool_call_id.unwrap_or("").to_string();
        let agent_type_opt = {
            let trimmed = agent_type.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        };
        events.emit(
            "agentic://subagent-session-linked",
            json!({
                "sessionId": child_session_id,
                "subagentDialogTurnId": subagent_dialog_turn_id,
                "parentSessionId": parent_session_id,
                "parentDialogTurnId": parent_dialog_turn_id,
                "parentToolCallId": parent_tool_call_id,
                "agentType": agent_type_opt,
                "modelId": Value::Null,
                "focusedReviewDisplayLabel": Value::Null,
                "continuationPolicy": Value::Null,
            }),
        );
    }

    /// Builds a child [`DaemonEventBridge`] bound to a parent session/tool call, emits
    /// `agentic://subagent-session-linked`, and tags all child events with `subagentParentInfo`.
    pub fn build_child_event_bridge(
        &self,
        events: DaemonEventBus,
        parent_session_id: &str,
        child_session_id: &str,
        tool_call_id: Option<&str>,
        agent_type: &str,
    ) -> Arc<DaemonEventBridge> {
        let parent_dialog_turn_id = self
            .active_turn_id(parent_session_id)
            .unwrap_or_default();
        self.emit_subagent_session_linked(
            &events,
            parent_session_id,
            child_session_id,
            tool_call_id,
            agent_type,
        );
        let usage_bus = events.clone();
        let publisher: RawEventPublisher = Arc::new(move |name, payload| {
            events.emit(name, payload);
        });
        let parent_info = SubagentParentInfo {
            tool_call_id: tool_call_id.unwrap_or("").to_string(),
            session_id: parent_session_id.to_string(),
            dialog_turn_id: parent_dialog_turn_id,
        };
        let bridge = DaemonEventBridge::with_publisher_and_journal(
            child_session_id, publisher, self.journal_for_session(child_session_id),
        )
        .with_history_store(&self.session_store)
        .with_usage_store(self.token_usage_store.get(), usage_bus)
        .with_subagent_parent(parent_info.clone());
        bridge.set_next_turn_metadata(TurnStartMetadata {
            user_message_metadata: Some(json!({"sessionRelationship": {
                "kind": "subagent", "parentSessionId": parent_info.session_id,
                "parentDialogTurnId": parent_info.dialog_turn_id,
                "parentToolCallId": parent_info.tool_call_id, "subagentType": agent_type,
            }})),
            ..Default::default()
        });
        Arc::new(bridge)
    }

    /// Builds an [`EventSinkPort`] for a spawned child subagent session (ready to plug
    /// directly into `SubagentExtension`'s child event sink factory).
    pub fn build_child_event_sink(
        &self,
        events: DaemonEventBus,
        parent_session_id: &str,
        child_session_id: &str,
        tool_call_id: Option<&str>,
        agent_type: &str,
    ) -> Arc<dyn EventSinkPort> {
        self.build_child_event_bridge(
            events,
            parent_session_id,
            child_session_id,
            tool_call_id,
            agent_type,
        )
    }

    /// Emits `agentic://session-model-fallback-applied` when a requested/saved model is
    /// unavailable and the kernel falls back to another configured model.
    pub fn emit_session_model_fallback_applied(
        &self,
        events: &DaemonEventBus,
        session_id: &str,
        previous_model_id: &str,
        new_model_id: &str,
        reason: &str,
    ) {
        events.emit(
            "agentic://session-model-fallback-applied",
            json!({
                "sessionId": session_id,
                "previousModelId": previous_model_id,
                "newModelId": new_model_id,
                "reason": reason,
            }),
        );
    }

    /// Emits `agentic://session-reasoning-preset-auto-cleared` when a session's reasoning
    /// preset is cleared because the resolved model does not support it.
    pub fn emit_session_reasoning_preset_auto_cleared(
        &self,
        events: &DaemonEventBus,
        session_id: &str,
        previous_preset_id: &str,
        reason: &str,
    ) {
        events.emit(
            "agentic://session-reasoning-preset-auto-cleared",
            json!({
                "sessionId": session_id,
                "previousPresetId": previous_preset_id,
                "reason": reason,
            }),
        );
    }

    /// Emits `agentic://prompt-suggestion` (carrying `sourceTurnId`, never `turnId`)
    /// when a post-turn follow-up prompt suggestion is produced.
    pub fn emit_prompt_suggestion(
        &self,
        events: &DaemonEventBus,
        session_id: &str,
        source_turn_id: &str,
        suggestion: &str,
    ) {
        let trimmed = suggestion.trim();
        if trimmed.is_empty() {
            return;
        }
        events.emit(
            "agentic://prompt-suggestion",
            json!({
                "sessionId": session_id,
                "sourceTurnId": source_turn_id,
                "suggestion": trimmed,
            }),
        );
    }

    /// Evicts a cached in-memory `KernelSession` (without deleting persisted history or
    /// emitting `SessionDeleted`) so the next access reloads cleanly from disk (e.g. after
    /// turn rewind truncation).
    pub async fn evict_cached_session(&self, session_id: &str) -> bool {
        let sid = session_id.trim();
        if sid.is_empty() {
            return false;
        }
        let existing = self.sessions.remove(sid).map(|(_, sess)| sess);
        if let Some(sess) = existing.as_ref() {
            // Wait for any in-flight short lock to settle cleanly before dropping.
            let _guard = sess.lock().await;
        }
        let removed_queue = self.queues.remove(sid).is_some();
        let removed_bridge = self.bridges.remove(sid).is_some();
        let removed_collab = self.collab_contexts.remove(sid).is_some();
        let removed_lru = self.session_last_used.remove(sid).is_some();
        let removed =
            existing.is_some() || removed_queue || removed_bridge || removed_collab || removed_lru;
        drop(existing);
        self.release_cached_journal(sid);
        removed
    }

    pub(super) fn journal_for_session(&self, sid: &str) -> Arc<SessionEventJournal> {
        self.event_journals.lock().unwrap_or_else(|e| e.into_inner()).acquire(sid)
    }

    fn release_cached_journal(&self, sid: &str) {
        self.event_journals.lock().unwrap_or_else(|e| e.into_inner()).release_cached(sid);
    }

    pub fn session_event_snapshot(
        &self,
        session_id: &str,
    ) -> openbitfun_agent_runtime::session_event_journal::SessionEventProjectionSnapshot {
        if self.deny_if_collab_session(session_id).is_err() {
            return openbitfun_agent_runtime::session_event_journal::SessionEventProjectionSnapshot {
                session_id: session_id.to_string(),
                stream_id: String::new(),
                cursor: 0,
                active_turn_id: None,
                events: Vec::new(),
            };
        }
        self.journal_for_session(session_id).snapshot(session_id)
    }

    pub fn session_events_since(
        &self,
        session_id: &str,
        stream_id: &str,
        cursor: u64,
    ) -> openbitfun_agent_runtime::session_event_journal::SessionEventBackfill {
        if self.deny_if_collab_session(session_id).is_err() {
            return SessionEventBackfill::SnapshotRequired;
        }
        let journal = self.event_journals.lock().unwrap_or_else(|e| e.into_inner()).lookup(session_id);
        journal.map_or(SessionEventBackfill::SnapshotRequired, |j| {
            j.events_since(session_id, stream_id, cursor)
        })
    }

    pub fn attach_extensions_store(&self, extensions: Arc<crate::extensions::ExtensionsStore>) {
        if let Ok(mut slot) = self.extensions_store.lock() {
            *slot = Some(extensions);
        }
    }

    pub fn attach_acp_bridge(&self, bridge: Arc<crate::acp_bridge::DaemonAcpBridge>) {
        if let Ok(mut slot) = self.acp_bridge.lock() {
            *slot = Some(bridge);
        }
    }

    pub(super) fn sync_acp_session_permission_mode(
        &self,
        session_id: &str,
        mode: Option<DaemonPermissionMode>,
    ) {
        let maybe_bridge = self.acp_bridge.lock().ok().and_then(|slot| slot.clone());
        if let Some(bridge) = maybe_bridge {
            bridge.set_session_permission_mode(
                session_id,
                crate::acp_bridge::map_daemon_permission_mode_to_acp(mode),
            );
        }
    }

    pub(super) async fn read_persisted_session_permission_mode(
        &self,
        session_id: &str,
        workspace_id: Option<&str>,
        workspace_path: Option<&str>,
        remote_connection_id: Option<&str>,
        remote_ssh_host: Option<&str>,
    ) -> Option<DaemonPermissionMode> {
        let state_path = self
            .session_store
            .resolve_session_state_json_path(
                session_id,
                workspace_id,
                workspace_path,
                remote_connection_id,
                remote_ssh_host,
            )
            .await?;
        let raw = tokio::fs::read_to_string(&state_path).await.ok()?;
        let value: Value = serde_json::from_str(&raw).ok()?;
        let raw_mode = value.pointer("/config/permission_mode")?.as_str()?;
        DaemonPermissionMode::parse(raw_mode)
    }

    pub(super) async fn persist_session_permission_mode(
        &self,
        session_id: &str,
        workspace_id: Option<&str>,
        workspace_path: Option<&str>,
        remote_connection_id: Option<&str>,
        remote_ssh_host: Option<&str>,
        mode: Option<DaemonPermissionMode>,
    ) -> Result<(), String> {
        let Some(state_path) = self
            .session_store
            .resolve_session_state_json_path(
                session_id,
                workspace_id,
                workspace_path,
                remote_connection_id,
                remote_ssh_host,
            )
            .await
        else {
            return Ok(());
        };

        let mut root = match tokio::fs::read_to_string(&state_path).await {
            Ok(raw) => serde_json::from_str::<Value>(&raw)
                .unwrap_or_else(|_| json!({ "schema_version": 1, "config": {} })),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if mode.is_none() {
                    return Ok(());
                }
                json!({ "schema_version": 1, "config": {} })
            }
            Err(err) => {
                return Err(format!(
                    "Failed to read session state for permission mode update: {err}"
                ));
            }
        };

        if !root.is_object() {
            root = json!({ "schema_version": 1, "config": {} });
        }
        let root_obj = root.as_object_mut().expect("root is object");
        let config_entry = root_obj
            .entry("config".to_string())
            .or_insert_with(|| json!({}));
        if !config_entry.is_object() {
            *config_entry = json!({});
        }
        let config_obj = config_entry.as_object_mut().expect("config is object");
        match mode {
            Some(value) => {
                config_obj.insert("permission_mode".to_string(), json!(value.as_str()));
            }
            None => {
                config_obj.remove("permission_mode");
            }
        }

        if let Some(parent) = state_path.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|err| format!("Failed to create session state dir: {err}"))?;
        }
        let encoded = serde_json::to_vec_pretty(&root)
            .map_err(|err| format!("Failed to encode session state: {err}"))?;
        let tmp_path = state_path.with_extension(format!("json.tmp.{}", uuid::Uuid::new_v4()));
        tokio::fs::write(&tmp_path, encoded)
            .await
            .map_err(|err| format!("Failed to write temp session state: {err}"))?;
        if let Err(err) = tokio::fs::rename(&tmp_path, &state_path).await {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(format!("Failed to commit session state: {err}"));
        }
        Ok(())
    }

    async fn default_permission_policy_from_config(&self) -> BashPermissionPolicy {
        let root = self.config_store.get_all().await;
        let preset = root
            .pointer("/tool_permissions/policy/preset")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let Some(preset) = preset else {
            // Fail closed to match UI default ("Ask") when unset.
            return BashPermissionPolicy::AlwaysAsk;
        };
        match preset.to_ascii_lowercase().as_str() {
            "full_access" | "full-access" | "allow" | "auto_allow" | "auto-allow" => {
                BashPermissionPolicy::AutoApprove
            }
            "auto_approve" | "auto-approve" | "auto" | "smart" => BashPermissionPolicy::Smart,
            "ask" | "always_ask" | "always-ask" => {
                let auto_approve_ask = root
                    .pointer("/tool_permissions/interaction/auto_approve_ask")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let model_strategy = root
                    .pointer("/tool_permissions/approval/strategy")
                    .and_then(Value::as_str)
                    .is_some_and(|s| s.eq_ignore_ascii_case("model"));
                if auto_approve_ask || model_strategy {
                    BashPermissionPolicy::Smart
                } else {
                    BashPermissionPolicy::AlwaysAsk
                }
            }
            _ => BashPermissionPolicy::AlwaysAsk,
        }
    }

    async fn sync_mcp_tools_into_session(
        extensions: &Option<Arc<crate::extensions::ExtensionsStore>>,
        scope: ScopeId,
        session: &mut KernelSession,
    ) {
        session.tools().unregister_scope(scope);
        let Some(ext) = extensions.as_ref() else {
            return;
        };
        let tools = ext.collect_kernel_tools().await;
        for tool in tools {
            if session.preset_id() == "research"
                && flint_harness::extensions::Memory2Extension::canonical_tool(tool.name()).is_some()
            {
                continue;
            }
            session.tools().register(scope, tool);
        }
    }

    pub fn sessions_root(&self) -> &Path {
        &self.sessions_root
    }

    pub fn catalog(&self) -> &DaemonModelCatalog {
        self.catalog.as_ref()
    }

    pub fn permission_broker(&self) -> &DaemonPermissionBroker {
        &self.permission_broker
    }

    pub fn user_input_broker(&self) -> &DaemonUserInputBroker {
        &self.user_input_broker
    }

    pub fn has_session(&self, session_id: &str) -> bool {
        self.sessions.contains_key(session_id)
    }

    fn touch_session(&self, session_id: &str) {
        let seq = self.access_seq.fetch_add(1, Ordering::Relaxed);
        self.session_last_used.insert(session_id.to_string(), seq);
    }

    fn has_busy_side_state(&self, session_id: &str) -> bool {
        let queued = self.queues.get(session_id).is_some_and(|q| {
            q.pending_steering_count() > 0 || q.pending_follow_up_count() > 0
        });
        // Match the broker list APIs: trim the filter, and treat an empty filter as "all".
        // Queue and bridge lookups still use the original session key.
        let filter = session_id.trim();
        let matches = |sid: &str| filter.is_empty() || sid == filter;
        queued
            || self.bridges.get(session_id).is_some_and(|bridge| bridge.is_turn_active())
            || self.permission_broker.pending.iter().any(|entry| matches(&entry.metadata.session_id))
            || self.user_input_broker.pending.iter().any(|entry| matches(&entry.entry.session_id))
    }

    pub fn is_session_busy(&self, session_id: &str) -> bool {
        // Track busy state via explicit active/pending turn state and side queues rather than
        // `sess.try_lock().is_err()`. `TurnCompleted` is emitted while `KernelSession`'s mutex
        // is still unwinding, so probing `try_lock()` would race with `ensure_queue_drain_watcher`
        // and strand queued follow-up turns.
        self.has_busy_side_state(session_id)
    }

    /// Closes and evicts all in-memory state for `session_id` (cancelling any active turn
    /// or pending interaction prompts). Returns `true` if any state existed.
    /// Ordinary RPC callers cannot close Collab-isolated sessions (P0-R01).
    pub fn close_session(&self, session_id: &str) -> bool {
        let sid = session_id.trim();
        if sid.is_empty() || self.is_collab_session(sid) {
            return false;
        }
        self.close_session_internal(sid)
    }

    fn close_session_internal(&self, sid: &str) -> bool {
        if sid.is_empty() {
            return false;
        }
        if let Some(q) = self.queues.get(sid) {
            q.cancel();
        }
        self.permission_broker.clear_active_turn_mode(sid, None);
        self.permission_broker
            .cancel_session_pending(sid, "session closed");
        self.user_input_broker.cancel_session_pending(sid);

        let removed_session = self.sessions.remove(sid).is_some();
        let removed_queue = self.queues.remove(sid).is_some();
        {
            // Detach even a late producer from the deleted stream.
            let mut journals = self.event_journals.lock().unwrap_or_else(|e| e.into_inner());
            journals.recent.remove(sid);
            journals.known.remove(sid);
        }
        let removed_bridge = self.bridges.remove(sid).is_some();
        let removed_collab = self.collab_contexts.remove(sid).is_some();
        let removed_model = self.session_model_selections.remove(sid).is_some();
        let removed_mode = self.session_mode_selections.remove(sid).is_some();
        let removed_lru = self.session_last_used.remove(sid).is_some();
        removed_session
            || removed_queue
            || removed_bridge
            || removed_collab
            || removed_model
            || removed_mode
            || removed_lru
    }

    fn is_collab_session(&self, session_id: &str) -> bool {
        let sid = session_id.trim();
        crate::sessions::is_collab_session_id(sid)
            || sid == "_collab_isolated"
            || self.collab_contexts.contains_key(sid)
    }

    pub(crate) fn deny_if_collab_session(&self, session_id: &str) -> Result<(), String> {
        if self.is_collab_session(session_id) {
            return Err(
                "collab-isolated sessions cannot be accessed or controlled via ordinary kernel RPC"
                    .to_string(),
            );
        }
        Ok(())
    }

    fn collab_session_dir(&self, session_id: &str) -> PathBuf {
        self.sessions_root.join("_collab_isolated").join(session_id)
    }

    /// Closes all live in-memory kernel sessions (used on daemon shutdown).
    pub fn shutdown_all(&self) {
        let ids: Vec<String> = self
            .sessions
            .iter()
            .map(|entry| entry.key().clone())
            .collect();
        for sid in ids {
            self.close_session_internal(&sid);
        }
    }

    /// Evicts oldest non-busy sessions until at most `max_idle` idle sessions remain cached.
    pub fn evict_idle_sessions_to_cap(
        &self,
        max_idle: usize,
        keep_session_id: Option<&str>,
    ) -> usize {
        if self.sessions.len() <= max_idle {
            return 0;
        }
        let mut idle_candidates: Vec<(u64, String)> = self
            .sessions
            .iter()
            .filter_map(|entry| {
                let sid = entry.key();
                if keep_session_id.is_some_and(|keep| keep == sid) {
                    return None;
                }
                if Arc::strong_count(entry.value()) > 1 || entry.value().try_lock().is_err() || self.has_busy_side_state(sid) {
                    return None;
                }
                let last_used = self
                    .session_last_used
                    .get(sid)
                    .map(|v| *v.value())
                    .unwrap_or(0);
                Some((last_used, sid.clone()))
            })
            .collect();

        let keep_is_idle = keep_session_id
            .is_some_and(|keep| self.sessions.contains_key(keep) && !self.is_session_busy(keep));
        let total_idle = idle_candidates.len() + usize::from(keep_is_idle);
        if total_idle <= max_idle {
            return 0;
        }

        idle_candidates.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        let excess = total_idle - max_idle;
        let mut evicted = 0usize;
        for (_, sid) in idle_candidates.into_iter().take(excess) {
            let removed = self
                .sessions
                .remove_if(&sid, |_, sess| {
                    Arc::strong_count(sess) == 1 && sess.try_lock().is_ok() && !self.has_busy_side_state(&sid)
                })
                .is_some();
            if removed {
                self.queues.remove(&sid);
                self.bridges.remove(&sid);
                self.collab_contexts.remove(&sid);
                self.session_model_selections.remove(&sid);
                self.session_mode_selections.remove(&sid);
                self.session_last_used.remove(&sid);
                self.release_cached_journal(&sid);
                evicted += 1;
            }
        }
        evicted
    }

    /// An admitted turn can still be waiting behind another executor. The
    /// display-oriented active_turn_id() reports only one of those IDs.
    ///
    /// Linearize the final rename with native admission/start (including all
    /// pending IDs). Keep serialization and file sync outside this section.
    pub(crate) fn while_history_turn_inactive<T>(
        &self,
        sid: &str,
        tid: &str,
        action: impl FnOnce() -> T,
    ) -> Option<T> {
        let busy = self.is_session_busy(sid);
        // An independently spawned child can share the same journal with
        // a subsequently opened top-level bridge. Exclude only the reconnect
        // cache and that exact bridge's reference; any other holder may be a
        // producer that has not published its first event. Reserve the
        // directory through the rename, not through parsing or file sync.
        let commit = |registered: Option<&Arc<SessionEventJournal>>| {
            let journals = self.event_journals.try_lock().ok()?;
            if let Some(journal) = journals.known.get(sid) {
                let cache_ref = usize::from(journals.recent.contains_key(sid));
                let bridge_ref =
                    usize::from(registered.is_some_and(|j| Arc::as_ptr(j) == journal.as_ptr()));
                if journal.strong_count() > cache_ref + bridge_ref {
                    return None;
                }
            }
            Some(action())
        };
        match self.bridges.try_entry(sid.to_owned())? {
            dashmap::mapref::entry::Entry::Occupied(bridge) => {
                let st = bridge.get().state.try_lock().ok()?;
                if st.active_turn_id == tid
                    || st
                        .pending_turns
                        .iter()
                        .any(|p| p.id.as_deref().is_none_or(|id| id == tid))
                    || ((busy || st.turn_started_at.is_some())
                        && st.active_turn_id.is_empty()
                        && st.pending_turns.is_empty())
                {
                    return None;
                }
                commit(bridge.get().journal.as_ref())
            }
            dashmap::mapref::entry::Entry::Vacant(_slot) if !busy => commit(None),
            _ => None,
        }
    }

    pub fn active_turn_id(&self, session_id: &str) -> Option<String> {
        if !self.is_session_busy(session_id) {
            return None;
        }
        self.bridges
            .get(session_id)
            .and_then(|bridge| bridge.active_turn_id())
    }

    pub fn prepare_turn_context(&self, session_id: &str, meta: TurnStartMetadata) {
        if let Some(bridge) = self.bridges.get(session_id) {
            bridge.set_next_turn_metadata(meta);
        }
    }

    pub fn list_presets(&self) -> Vec<HarnessPresetInfo> {
        self.registry.list()
    }

    pub fn list_presets_for_workspace(
        &self,
        workspace_path: Option<&str>,
    ) -> Vec<HarnessPresetInfo> {
        let ws = workspace_path
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(Path::new);
        self.registry.list_for_workspace(ws)
    }

    pub(super) async fn resolve_workspace_assistant_context(
        &self,
        req: &OpenKernelSessionRequest,
        workspace_id: Option<&str>,
        cwd: &Path,
        launch_root: Option<&Path>,
    ) -> Result<KernelAssistantContext, String> {
        let mut ws = match workspace_id {
            Some(id) => self.workspace_store.find_workspace_any(id).await,
            None => None,
        };
        if ws.is_none() {
            ws = self
                .workspace_store
                .find_workspace_by_path(&cwd.to_string_lossy())
                .await;
        }
        let owner = ws.as_ref().filter(|w| w.workspace_kind == "assistant");
        let id = req
            .assistant_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                ws.as_ref()?
                    .assistant_id
                    .as_deref()
                    .filter(|s| !s.is_empty())
            })
            .or_else(|| owner.map(|w| w.id.as_str()));
        let root = match (launch_root, id) {
            (Some(path), _) => Some(path.to_owned()),
            (None, Some(id)) => {
                let assistant =
                    match owner.filter(|w| w.id == id || w.assistant_id.as_deref() == Some(id)) {
                        Some(w) => w.clone(),
                        None => self
                            .workspace_store
                            .find_assistant_workspace(id)
                            .await
                            .ok_or_else(|| format!("Unknown assistant workspace: {id}"))?,
                    };
                Some(PathBuf::from(assistant.root_path))
            }
            _ => None,
        };
        if let Some(path) = &root {
            if !path.is_absolute() {
                return Err("Assistant root must be an absolute path".into());
            }
            if !tokio::fs::metadata(path).await.is_ok_and(|m| m.is_dir()) {
                return Err("Assistant workspace is unavailable".into());
            }
        }
        let chief = req.inject_chief_context.unwrap_or_else(|| {
            owner.is_some_and(|w| {
                w.tags
                    .iter()
                    .any(|tag| tag.eq_ignore_ascii_case(flint_super_agent::DEFAULT_CHIEF_ID))
                    || w.assistant_id.as_deref().is_some_and(|id| {
                        id.eq_ignore_ascii_case(flint_super_agent::DEFAULT_CHIEF_ID)
                    })
            })
        });
        Ok(KernelAssistantContext {
            id: id.map(str::to_owned),
            root: root.map(|p| p.to_string_lossy().into_owned()),
            assistant_kind_hint: req.is_assistant_workspace,
            chief,
        })
    }

    // Resolve once, before creating a workspace port or reusing a cached one.
    // A missing connectionId on cold restore is not evidence of local ownership:
    // remote SSH workspaces either bind to a live, authenticated `DaemonRemoteSshWorkspacePort`
    // or fail closed with `NATIVE_SSH_UNBOUND`, never falling back to `LocalWorkspacePort`.
    async fn resolve_execution_workspace(
        &self,
        req: &OpenKernelSessionRequest,
    ) -> Result<ResolvedDaemonWorkspace, String> {
        let meta = self
            .session_store
            .load_session_metadata(
                crate::sessions::SessionScope {
                    workspace_id: req.workspace_id.clone(),
                    workspace_path: req.workspace_path.clone(),
                    ..Default::default()
                },
                &req.session_id,
            )
            .await?;
        let meta = meta.as_ref();

        let id = req
            .workspace_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let requested_path = req
            .workspace_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let mut ws = match id {
            Some(id) => self.workspace_store.find_workspace_any(id).await,
            None => None,
        };
        if requested_path.is_none() && ws.is_none() {
            ws = self.workspace_store.get_active().await;
        }
        // Keep the resolution order: explicit path, workspace id, active workspace,
        // and finally the kernel session directory.
        let path = requested_path.or_else(|| ws.as_ref().map(|w| w.root_path.as_str()));
        let path_owner = match path {
            Some(p) if ws.as_ref().is_none_or(|w| w.root_path != p) => {
                self.workspace_store.find_workspace_by_path(p).await
            }
            _ => None,
        };
        let bound_root = meta
            .and_then(|m| {
                m.extra
                    .get("executionTarget")
                    .or_else(|| m.custom_metadata.as_ref()?.get("executionTarget"))
            })
            .and_then(|v| value_str(v, &["rootPath", "root_path"]));

        let owner_workspace_id = req
            .workspace_id
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| meta.and_then(|m| m.workspace_id.as_deref()))
            .or_else(|| path_owner.as_ref().or(ws.as_ref()).map(|w| w.id.as_str()))
            .map(str::to_owned);
        let is_subagent = meta.is_some_and(|m| m.is_subagent());

        // Check every source of remote SSH identity before ever constructing a local port.
        let mut is_remote_workspace = req
            .remote_connection_id
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
            || meta.is_some_and(|m| {
                m.remote_connection_id.is_some() || m.remote_ssh_host.is_some()
            })
            || id.is_some_and(|id| id.starts_with("remote-ws-"))
            || meta
                .and_then(|m| m.workspace_id.as_deref())
                .is_some_and(|id| id.starts_with("remote-ws-"))
            || ws
                .iter()
                .chain(path_owner.iter())
                .any(crate::workspace::WorkspaceInfoDto::has_remote_identity);

        let mut candidate_connection_id = req
            .remote_connection_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| {
                meta.and_then(|m| m.remote_connection_id.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
            .or_else(|| {
                ws.iter().chain(path_owner.iter()).find_map(|w| {
                    [w.metadata.as_ref(), w.identity.as_ref()]
                        .into_iter()
                        .flatten()
                        .find_map(|m| {
                            value_str(
                                m,
                                &[
                                    "connectionId",
                                    "connection_id",
                                    "remoteConnectionId",
                                    "remote_connection_id",
                                ],
                            )
                            .map(str::to_owned)
                        })
                        .or_else(|| {
                            w.extra
                                .get("connectionId")
                                .or_else(|| w.extra.get("connection_id"))
                                .or_else(|| w.extra.get("remoteConnectionId"))
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(str::to_owned)
                        })
                })
            });

        let mut candidate_remote_root = requested_path
            .or(bound_root)
            .or_else(|| meta.and_then(|m| m.workspace_path.as_deref()))
            .or_else(|| ws.as_ref().map(|w| w.root_path.as_str()))
            .or_else(|| path_owner.as_ref().map(|w| w.root_path.as_str()))
            .map(str::to_owned);

        // Both SSH catalogs can contain records absent from the main catalog.
        // They can veto a local port (and supply a registered remote root), but never
        // authorize an unauthenticated transport: live connection ownership is verified below.
        #[derive(Deserialize, Default)]
        #[serde(rename_all = "camelCase")]
        struct Registrations {
            #[serde(default)]
            remote_workspaces: HashMap<String, Value>,
            #[serde(default)]
            entries: Vec<Value>,
            active: Option<Value>,
        }
        fn posix_parts(path: &str) -> Option<Vec<&str>> {
            if !path.starts_with('/') {
                return None;
            }
            let mut parts = Vec::new();
            for part in path.split('/') {
                match part {
                    "" | "." => (),
                    ".." => {
                        parts.pop();
                    }
                    p => parts.push(p),
                }
            }
            Some(parts)
        }
        let lookup_id = id.or_else(|| ws.as_ref().map(|w| w.id.as_str()));
        let matches = |key: Option<&str>, row: &Value| {
            if [lookup_id, meta.and_then(|m| m.workspace_id.as_deref())]
                .into_iter()
                .flatten()
                .any(|i| key == Some(i) || value_str(row, &["workspaceId", "id"]) == Some(i))
            {
                return true;
            }
            let Some(root) = value_str(row, &["remotePath", "rootPath"]).and_then(posix_parts)
            else {
                return false;
            };
            [
                path,
                bound_root,
                meta.and_then(|m| m.workspace_path.as_deref()),
            ]
            .into_iter()
            .flatten()
            .any(|candidate| {
                // Explicit local id + matching root disambiguates the same POSIX spelling.
                let owned_local = ws.as_ref().is_some_and(|w| {
                    req.workspace_id.as_deref() == Some(&w.id) && candidate == w.root_path
                });
                !owned_local && posix_parts(candidate).is_some_and(|p| p.starts_with(&root))
            })
        };
        if lookup_id.is_some() || path.is_some() || bound_root.is_some() || meta.is_some() {
            for name in ["workspace_ext_state.json", "remote_workspaces.json"] {
                let bytes = match tokio::fs::read(self.base_dir.join(name)).await {
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                    res => res.map_err(|e| {
                        format!("Cannot verify SSH workspace ownership in {name}: {e}")
                    })?,
                };
                let records: Registrations = serde_json::from_slice(&bytes)
                    .map_err(|e| format!("Cannot verify SSH workspace ownership in {name}: {e}"))?;
                let matched_row = records
                    .remote_workspaces
                    .iter()
                    .find(|(key, row)| matches(Some(key), row))
                    .map(|(_, row)| row)
                    .or_else(|| {
                        records
                            .active
                            .iter()
                            .chain(&records.entries)
                            .find(|row| matches(None, row))
                    });
                if let Some(row) = matched_row {
                    is_remote_workspace = true;
                    if candidate_connection_id.is_none() {
                        candidate_connection_id =
                            value_str(row, &["connectionId", "connection_id", "remoteConnectionId"])
                                .map(str::to_owned);
                    }
                    if candidate_remote_root.is_none() {
                        candidate_remote_root =
                            value_str(row, &["remotePath", "rootPath"]).map(str::to_owned);
                    }
                }
            }
        }

        if is_remote_workspace {
            let conn_id = candidate_connection_id.ok_or_else(|| NATIVE_SSH_UNBOUND.to_string())?;
            let remote_root = candidate_remote_root
                .filter(|p| !p.trim().is_empty())
                .ok_or_else(|| NATIVE_SSH_UNBOUND.to_string())?;
            let root = PathBuf::from(&remote_root);
            let port = resolve_daemon_workspace_port(&root, Some(&conn_id)).await?;
            return Ok(ResolvedDaemonWorkspace {
                root,
                owner_workspace_id,
                is_subagent,
                remote_connection_id: Some(conn_id),
                port,
            });
        }

        // Only probe a bound worktree locally once remote ownership is ruled out.
        let root = bound_root
            .map(Path::new)
            .filter(|p| p.is_dir())
            .map(Path::to_owned)
            .or_else(|| path.map(PathBuf::from))
            .unwrap_or_else(|| self.sessions_root.join(req.session_id.trim()));
        let port = resolve_daemon_workspace_port(&root, None).await?;
        Ok(ResolvedDaemonWorkspace {
            root,
            owner_workspace_id,
            is_subagent,
            remote_connection_id: None,
            port,
        })
    }

    fn checked_native_cache(
        &self,
        sid: &str,
        owner: Option<&Path>,
    ) -> Result<Option<SessionModelSelectionState>, String> {
        let cached = self
            .session_model_selections
            .get(sid)
            .map(|s| s.value().clone());
        if let Some((previous, requested)) =
            cached.as_ref().and_then(|s| s.owner.as_deref()).zip(owner)
        {
            if previous != requested {
                return Err("Session is active under a different workspace".into());
            }
        }
        Ok(cached)
    }

    fn cache_applied_selection(
        &self,
        sid: &str,
        owner: Option<PathBuf>,
        id: String,
        cfg: &KernelConfig,
    ) {
        let mut entry = self
            .session_model_selections
            .entry(sid.to_owned())
            .or_insert_with(|| SessionModelSelectionState {
                owner: None,
                model_id: id.clone(),
                reasoning_preset: None,
                service_tier: None,
                routing_mode: None,
            });
        if owner.is_some() {
            entry.owner = owner;
        }
        entry.model_id = id;
        entry.reasoning_preset.clone_from(&cfg.reasoning_effort);
        entry.service_tier.clone_from(&cfg.service_tier);
    }

    async fn checked_session_effort(
        &self,
        sid: &str,
        model: Option<&str>,
        effort: Option<String>,
        events: &DaemonEventBus,
    ) -> Option<String> {
        let id = effort?;
        let Some(model) = model else { return Some(id) };
        let applied = self
            .catalog
            .reasoning_preset_support(model)
            .await
            .canonical(&id);
        if applied.is_none() {
            self.emit_session_reasoning_preset_auto_cleared(
                events,
                sid,
                &id,
                &format!("Reasoning preset `{id}` is not supported by model `{model}`"),
            );
        }
        applied
    }

    /// Resolves `requested_model` directly from `DaemonModelCatalog`, falling back to
    /// the configured default model when the requested model is missing/disabled.
    /// Returns `(resolved, Some(previous_model_id))` when a fallback occurred.
    async fn resolve_model_with_fallback(
        &self,
        requested_model: &str,
    ) -> Result<(ResolvedModelConfig, Option<String>), String> {
        let trimmed = requested_model.trim();
        if let Some(resolved) = self.catalog.resolve_model(trimmed).await {
            return Ok((resolved, None));
        }
        if let Some(default_id) = self.catalog.default_model_id().await {
            if let Some(fallback) = self.catalog.resolve_model(&default_id).await {
                return Ok((fallback, Some(trimmed.to_string())));
            }
        }
        Err(format!("unable to resolve configured model `{trimmed}`"))
    }

    pub async fn open_session(
        &self,
        req: OpenKernelSessionRequest,
        events: DaemonEventBus,
    ) -> Result<KernelSessionSummary, String> {
        self.open_session_inner(req, events, false, None)
            .await
            .map(|(summary, _)| summary)
    }

    pub(crate) async fn open_delegated_session(
        &self,
        req: OpenKernelSessionRequest,
        events: DaemonEventBus,
        assistant_root: Option<&Path>,
    ) -> Result<NativeExecutionSelection, String> {
        self.open_session_inner(req, events, false, assistant_root)
            .await
            .map(|(_, applied)| applied)
    }

    pub(super) async fn open_session_inner(
        &self,
        mut req: OpenKernelSessionRequest,
        events: DaemonEventBus,
        for_compaction: bool,
        launch_root: Option<&Path>,
    ) -> Result<(KernelSessionSummary, NativeExecutionSelection), String> {
        let session_id = req.session_id.trim().to_string();
        self.deny_if_collab_session(&session_id)?;
        validate_session_id(&session_id)?;
        if req
            .preset_id
            .as_deref()
            .map(|p| map_agent_type_to_preset(p) == flint_harness::COLLAB_READONLY_PRESET_ID)
            .unwrap_or(false)
        {
            return Err(
                "collab_readonly preset can only be mounted internally with a host RoomExecutionContext"
                    .to_string(),
            );
        }

        let has_binding = req.workspace_id.is_some()
            || req.workspace_path.is_some()
            || req.assistant_id.is_some()
            || launch_root.is_some();
        if !self.has_session(&session_id)
            && req.workspace_id.is_none()
            && req.workspace_path.is_none()
        {
            if let Some(id) = &req.assistant_id {
                req.workspace_id = self
                    .workspace_store
                    .find_assistant_workspace(id)
                    .await
                    .map(|ws| ws.id);
            }
        }
        let resolved_ws = self.resolve_execution_workspace(&req).await?;
        let workspace_dir = resolved_ws.root.clone();
        let workspace_id = resolved_ws.owner_workspace_id.clone();
        let stored_subagent = resolved_ws.is_subagent;
        let is_remote_workspace = resolved_ws.is_remote();
        let workspace_port = Arc::clone(&resolved_ws.port);
        let assistant = self
            .resolve_workspace_assistant_context(
                &req,
                workspace_id.as_deref(),
                &workspace_dir,
                launch_root,
            )
            .await?;

        let preset_id = req
            .preset_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(map_agent_type_to_preset)
            .or_else(|| {
                self.session_mode_selections
                    .get(&session_id)
                    .map(|e| e.value().clone())
            })
            .unwrap_or_else(|| "standard".to_string());

        let requested_reasoning = req
            .reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let requested_service_tier = req
            .service_tier
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        // Two cold requests must not create independent in-memory writers for one JSONL.
        let cold_guard = if !self.has_session(&session_id) {
            Some(self.selection_gate(&session_id).lock().await)
        } else {
            None
        };
        let (owner, metadata) = self
            .session_store
            .native_selection_record(
                crate::sessions::SessionScope {
                    workspace_id: req.workspace_id.clone(),
                    workspace_path: req.workspace_path.clone(),
                    remote_connection_id: req.remote_connection_id.clone(),
                    ..Default::default()
                },
                &session_id,
            )
            .await?;
        let cached = self.checked_native_cache(&session_id, owner.as_deref())?;
        let saved = NativeExecutionSelection::from_metadata(metadata.as_ref());
        let saved_slot = saved.model.as_deref().filter(|id| {
            matches!(
                id.to_ascii_lowercase().as_str(),
                "primary" | "fast" | "default" | "auto" | "economy"
            )
        });
        // Idempotent open: if already live in memory, optionally hot-swap preset, model, reasoning, or service_tier.
        if let Some(existing) = self.sessions.get(&session_id).map(|e| Arc::clone(e.value())) {
            drop(cold_guard);
            if for_compaction {
                let guard = existing.try_lock().map_err(|_| "Session is busy; cannot compact during another operation")?;
                return Ok((summarize(&session_id, &guard), NativeExecutionSelection::applied(&guard)));
            }
            self.touch_session(&session_id);
            let mut guard = existing.lock().await;
            if let Some(id) = &workspace_id {
                guard.config_mut().metadata.insert("workspace_id".into(), id.clone());
            }
            let memory_changed = has_binding && assistant.apply_memory(guard.config_mut());
            if stored_subagent {
                guard.config_mut().metadata.insert("is_subagent".into(), "true".into());
            }
            if memory_changed || guard.preset_id() != preset_id {
                self.registry.apply_to_session(&mut guard, &preset_id).await?;
                self.session_mode_selections
                    .insert(session_id.clone(), preset_id.clone());
            }
            let mut model_key = guard.config().metadata.get("catalog_model_id").cloned();
            let mut effort = guard.config().reasoning_effort.clone();
            if let Some(model_id) = req
                .model_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or(saved_slot)
            {
                let (resolved, fell_back_from) = self.resolve_model_with_fallback(model_id).await?;
                let id = resolved.id.clone();
                if model_key.as_ref() != Some(&id) || fell_back_from.is_some() {
                    effort = None;
                }
                guard.switch_model(resolved.provider, resolved.model_name.clone());
                resolved.apply_to(guard.config_mut());
                if let Some(prev) = fell_back_from {
                    self.emit_session_model_fallback_applied(
                        &events,
                        &session_id,
                        &prev,
                        &id,
                        &format!(
                            "Configured model `{prev}` is unavailable; fell back to `{id}`"
                        ),
                    );
                }
                model_key = Some(id);
            }
            let effort = requested_reasoning.or(effort);
            let applied = self
                .checked_session_effort(&session_id, model_key.as_deref(), effort, &events)
                .await;
            guard.config_mut().reasoning_effort = applied;
            self.web_search_runtime.attach(guard.config_mut());
            if let Some(tier) = requested_service_tier {
                guard.config_mut().service_tier = Some(tier);
            }
            if let Some(id) = model_key {
                self.cache_applied_selection(&session_id, owner, id, guard.config());
            }
            let attached_orch = self.orchestration_hook.lock().ok().and_then(|g| g.clone());
            Self::sync_orchestration_tools_into_session(
                &attached_orch,
                self.orchestration_tool_scope,
                &mut guard,
            );
            Self::sync_image_generation_tool_into_session(
                &self.config_store,
                &self.registry,
                self.image_tool_scope,
                &mut guard,
            )
            .await;
            let prefs = self.config_store.get_path(Some("ai.compaction")).await.ok();
            guard.apply_desktop_compaction(prefs.as_ref(), None)?;
            return Ok((summarize(&session_id, &guard), NativeExecutionSelection::applied(&guard)));
        }

        // A cached Auto (None) is authoritative. Never pair a disk override with
        // the credentials or capabilities of a different deployment.
        let prior_deployment = cached
            .as_ref()
            .map(|s| s.model_id.as_str())
            .or_else(|| NativeExecutionSelection::effort_owner(metadata.as_ref()));
        let prior_effort = cached
            .as_ref()
            .map(|s| s.reasoning_preset.clone())
            .unwrap_or(saved.reasoning);
        let explicit_model = req
            .model_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or(saved.model)
            .or_else(|| cached.as_ref().map(|s| s.model_id.clone()));

        let mut cfg = KernelConfig {
            workdir: workspace_dir.clone(),
            // On local Windows desktops, enable fast zero-fork batch file reading for Freehand.
            batch_read_files: cfg!(windows) && !is_remote_workspace,
            ..KernelConfig::default()
        };

        self.web_search_runtime.attach(&mut cfg);
        let mut resolved_model_id: Option<String> = None;
        if let Some(model_ref) = explicit_model {
            let (resolved, fell_back_from) = self.resolve_model_with_fallback(&model_ref).await?;
            let resolved_id = resolved.id.clone();
            resolved.apply_to(&mut cfg);
            resolved_model_id = Some(resolved_id.clone());
            if let Some(prev) = fell_back_from {
                self.emit_session_model_fallback_applied(
                    &events,
                    &session_id,
                    &prev,
                    &resolved_id,
                    &format!(
                        "Configured model `{prev}` is unavailable; fell back to `{resolved_id}`"
                    ),
                );
            }
        } else if let Some(default_id) = self.catalog.default_model_id().await {
            if let Some(resolved) = self.catalog.resolve_model(&default_id).await {
                resolved_model_id = Some(resolved.id.clone());
                resolved.apply_to(&mut cfg);
            }
        }

        let same_model = prior_deployment == resolved_model_id.as_deref();
        let effort = requested_reasoning.or(if same_model { prior_effort } else { None });
        cfg.reasoning_effort = self
            .checked_session_effort(&session_id, resolved_model_id.as_deref(), effort, &events)
            .await;
        cfg.service_tier = requested_service_tier
            .or_else(|| cached.and_then(|s| s.service_tier))
            .or(saved.tier);
        if let Some(id) = resolved_model_id {
            self.cache_applied_selection(&session_id, owner, id, &cfg);
        }

        if let Some(policy_str) = req.permission_policy.as_deref() {
            if let Some(parsed) = BashPermissionPolicy::parse(policy_str) {
                cfg.permission_policy = parsed;
            }
            if let Some(mode) = DaemonPermissionMode::parse(policy_str) {
                self.permission_broker
                    .set_session_mode(&session_id, Some(mode));
            }
        } else {
            cfg.permission_policy = self.default_permission_policy_from_config().await;
        }
        {
            let root = self.config_store.get_all().await;
            if let Some(rounds) = root.pointer("/ai/max_rounds").and_then(Value::as_u64) {
                cfg.max_turns = Some(rounds.clamp(1, 500));
            }
            if let Some(idle_secs) = root
                .pointer("/ai/stream_idle_timeout_secs")
                .and_then(Value::as_u64)
            {
                if idle_secs > 0 {
                    cfg.stream_idle_timeout_ms = idle_secs.saturating_mul(1000).clamp(10_000, 3_600_000);
                }
            }
            if let Some(ttft_secs) = root
                .pointer("/ai/stream_ttft_timeout_secs")
                .and_then(Value::as_u64)
            {
                cfg.stream_first_byte_timeout_ms = if ttft_secs == 0 {
                    0
                } else {
                    ttft_secs.saturating_mul(1000).clamp(5_000, 1_800_000)
                };
            }
        }
        let effective_inject_chief = assistant.chief;
        assistant.apply_memory(&mut cfg);

        if let Some(id) = workspace_id {
            cfg.metadata.insert("workspace_id".into(), id);
        }
        if stored_subagent {
            cfg.metadata.insert("is_subagent".into(), "true".into());
        }
        if effective_inject_chief {
            cfg.metadata
                .insert("inject_chief_context".into(), "true".into());
        }

        let usage_bus = events.clone();
        let publisher: RawEventPublisher = Arc::new(move |name, payload| {
            events.emit(name, payload);
        });
        let events_bridge = Arc::new(DaemonEventBridge::with_publisher_and_journal(
            &session_id,
            Arc::clone(&publisher),
            self.journal_for_session(&session_id),
        ).with_history_store(&self.session_store).with_usage_store(self.token_usage_store.get(), usage_bus));
        let event_sink: Arc<dyn EventSinkPort> = events_bridge.clone();
        let mut perm_port = DaemonPermissionPort::new(
            &session_id,
            self.permission_broker.clone(),
            Arc::clone(&publisher),
        )
        .with_event_bridge(Arc::clone(&events_bridge));
        if let Some(ws_id) = req
            .workspace_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            perm_port = perm_port.with_project_id(ws_id);
        }
        let permissions: Arc<dyn PermissionPort> = Arc::new(perm_port);
        let user_input: Arc<dyn UserInputPort> = Arc::new(DaemonUserInputPort::new(
            &session_id,
            self.user_input_broker.clone(),
            publisher,
        ));
        let workspace = workspace_port;
        let checkpoints: Arc<dyn CheckpointPort> = Arc::new(
            DaemonCheckpointPort::with_workspace_store(
                self.checkpoint_service(),
                Arc::clone(&self.workspace_store),
                req.workspace_id.clone(),
                workspace_dir.clone(),
                is_remote_workspace,
            ),
        );

        let ports = HostPorts {
            workspace,
            permissions,
            user_input: Some(user_input),
            checkpoints,
            events: event_sink,
        };

        let session_dir = self.sessions_root.join(&session_id);
        let workspace_hint = workspace_dir.to_string_lossy().into_owned();

        // One-shot non-destructive lazy import if continuing a legacy session.
        let legacy_dir = match req
            .legacy_session_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(dir) => Some(PathBuf::from(dir)),
            None => self
                .session_store
                .resolve_storage_directory(
                    req.workspace_id.as_deref(),
                    Some(&workspace_hint),
                    Some(&session_id),
                )
                .await
                .ok(),
        };
        let mut auto_allowed = true;
        if let Some(legacy_path) = legacy_dir {
            for (name, state) in [("metadata.json", false), ("state.json", true)] {
                if let Ok(bytes) = tokio::fs::read(legacy_path.join(name)).await {
                    let doc: Value = serde_json::from_slice(&bytes).map_err(|e| format!("Invalid session {name}: {e}"))?;
                    let config = if state { doc.get("config").unwrap_or(&Value::Null) } else { &doc };
                    auto_allowed &= flint_kernel::compaction::session_allows_automatic(config);
                }
            }
            let target_jsonl = session_dir.join("session.jsonl");
            if !target_jsonl.exists() && legacy_path.join("turns").is_dir() {
                let _ = lazy_import_legacy_session_into_tree(
                    &legacy_path,
                    &target_jsonl,
                    &workspace_hint,
                    &preset_id,
                    cfg.provider,
                );
            }
        }

        let mut session = KernelSession::open_with_session_id(
            &session_dir,
            Some(&session_id),
            &preset_id,
            "",
            cfg,
            ports,
        )
        .map_err(|e| format!("failed to open kernel session: {e}"))?;

        self.registry
            .apply_to_session(&mut session, &preset_id)
            .await?;

        let prefs = self.config_store.get_path(Some("ai.compaction")).await.ok();
        session.apply_desktop_compaction(prefs.as_ref(), Some(auto_allowed))?;

        let attached_extensions = self
            .extensions_store
            .lock()
            .ok()
            .and_then(|g| g.clone());
        Self::sync_mcp_tools_into_session(&attached_extensions, self.mcp_tool_scope, &mut session)
            .await;

        let attached_orch = self.orchestration_hook.lock().ok().and_then(|g| g.clone());
        Self::sync_orchestration_tools_into_session(
            &attached_orch,
            self.orchestration_tool_scope,
            &mut session,
        );
        Self::sync_image_generation_tool_into_session(
            &self.config_store,
            &self.registry,
            self.image_tool_scope,
            &mut session,
        )
        .await;

        if let Some(session_prompt) = self
            .build_session_system_context(
                &session_id,
                &assistant,
                &workspace_dir,
                is_remote_workspace,
                stored_subagent,
            )
            .await
        {
            let _ = session
                .extensions()
                .unmount_scope(self.session_context_scope, session.tools())
                .await;
            let _ = session
                .extensions()
                .mount(
                    self.session_context_scope,
                    Arc::new(DaemonSessionContextExtension {
                        prompt_fragment: session_prompt,
                    }),
                    session.tools(),
                    session.session_id(),
                    &session.session_dir().to_path_buf(),
                    session.config(),
                    session.ports(),
                )
                .await;
        }

        if effective_inject_chief {
            if let Some(chief_prompt) = self.build_chief_system_context().await {
                let _ = session
                    .extensions()
                    .unmount_scope(self.chief_context_scope, session.tools())
                    .await;
                let _ = session
                    .extensions()
                    .mount(
                        self.chief_context_scope,
                        Arc::new(DaemonChiefContextExtension {
                            prompt_fragment: chief_prompt,
                        }),
                        session.tools(),
                        session.session_id(),
                        &session.session_dir().to_path_buf(),
                        session.config(),
                        session.ports(),
                    )
                    .await;
            }
        }

        let summary = (summarize(&session_id, &session), NativeExecutionSelection::applied(&session));
        let queue = session.queue();
        let _ = events_bridge.execution_queue.set(queue.clone());
        self.queues.insert(session_id.clone(), queue);
        self.bridges.insert(session_id.clone(), events_bridge);
        self.sessions
            .insert(session_id.clone(), Arc::new(Mutex::new(session)));
        self.touch_session(&session_id);
        self.evict_idle_sessions_to_cap(MAX_IDLE_CACHED_SESSIONS, Some(&session_id));
        Ok(summary)
    }

    pub fn submit_turn(
        &self,
        session_id: &str,
        user_text: String,
        images: Vec<Value>,
    ) -> Result<(), String> {
        self.submit_turn_with_id(session_id, None, user_text, images)
    }

    pub fn submit_turn_with_id(
        &self,
        session_id: &str,
        turn_id: Option<String>,
        user_text: String,
        images: Vec<Value>,
    ) -> Result<(), String> {
        self.deny_if_collab_session(session_id)?;
        let sess = self
            .sessions
            .get(session_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| format!("kernel session `{session_id}` is not open"))?;
        let queue = self
            .queues
            .get(session_id)
            .map(|e| e.value().clone())
            .ok_or_else(|| format!("kernel session `{session_id}` queue is missing"))?;
        let bridge = self
            .bridges
            .get(session_id)
            .map(|e| Arc::clone(e.value()));
        self.touch_session(session_id);

        // Capture cancel epoch & arm pending turn tracking synchronously BEFORE `tokio::spawn`
        // so:
        // 1. Concurrent queue submits immediately see `is_session_busy() == true` (no double-start).
        // 2. Clicking Stop while waiting on `sess.lock()` or MCP tool sync is never swallowed.
        let turn_id = Some(turn_id.filter(|id| !id.trim().is_empty())
            .unwrap_or_else(|| format!("turn_{}", uuid::Uuid::new_v4().simple())));
        let submitted_cancel_epoch = queue.cancel_epoch();
        let pending_guard = bridge
            .as_ref()
            .map(|b| b.begin_pending_turn(turn_id.as_deref()));

        let broker = self.permission_broker.clone();
        let sid = session_id.to_string();
        let attached_extensions = self
            .extensions_store
            .lock()
            .ok()
            .and_then(|g| g.clone());
        let mcp_scope = self.mcp_tool_scope;
        let attached_orch = self.orchestration_hook.lock().ok().and_then(|g| g.clone());
        let orch_scope = self.orchestration_tool_scope;
        let image_scope = self.image_tool_scope;
        let registry = Arc::clone(&self.registry);
        let suggestion_hook = self
            .prompt_suggestion_hook
            .lock()
            .ok()
            .and_then(|g| g.clone());
        let configs = Arc::clone(&self.config_store);
        tokio::spawn(async move {
            let pending_guard = pending_guard;
            let mut guard = sess.lock().await;
            if queue.cancel_epoch() != submitted_cancel_epoch {
                let _ = queue.drain_steering();
                broker.clear_active_turn_mode(&sid, turn_id.as_deref());
                drop(guard);
                drop(pending_guard);
                if let (Some(b), Some(tid)) = (bridge.as_ref(), turn_id.as_deref()) {
                    b.emit_cancelled_before_start(tid);
                }
                return;
            }
            Self::sync_mcp_tools_into_session(&attached_extensions, mcp_scope, &mut guard).await;
            Self::sync_orchestration_tools_into_session(&attached_orch, orch_scope, &mut guard);
            Self::sync_image_generation_tool_into_session(
                &configs,
                &registry,
                image_scope,
                &mut guard,
            )
            .await;
            let prefs = configs.get_path(Some("ai.compaction")).await.ok();
            if let Err(error) = guard.apply_desktop_compaction(prefs.as_ref(), None) {
                guard.config_mut().compaction.enabled = false;
                log::warn!("{error}; automatic compaction disabled");
            }
            let outcome = guard
                .submit_turn_with_id_and_cancel_epoch(
                    turn_id.clone(),
                    user_text,
                    images,
                    submitted_cancel_epoch,
                )
                .await;
            // Serialize terminal history publication with admission of the next kernel turn.
            if let Some(bridge) = &bridge {
                bridge.flush_completion().await;
            }
            broker.clear_active_turn_mode(&sid, turn_id.as_deref());
            drop(guard);
            drop(pending_guard);

            if let (Some(hook), Some(b), flint_kernel::KernelTurnOutcome::Completed(summary)) =
                (suggestion_hook, bridge, outcome)
            {
                let source_turn_id = turn_id.unwrap_or_default();
                if !summary.trim().is_empty() && !source_turn_id.trim().is_empty() {
                    let sid_for_sug = sid.clone();
                    tokio::spawn(async move {
                        if let Some(suggestion) =
                            hook(sid_for_sug.clone(), source_turn_id.clone(), summary).await
                        {
                            let trimmed = suggestion.trim();
                            if !trimmed.is_empty() {
                                b.emit_raw_event(
                                    "agentic://prompt-suggestion",
                                    json!({
                                        "sessionId": sid_for_sug,
                                        "sourceTurnId": source_turn_id,
                                        "suggestion": trimmed,
                                    }),
                                );
                            }
                        }
                    });
                }
            }
        });
        Ok(())
    }

    /// Execute a host-controlled Collab Room L1 ReadOnly turn with hard-enforced
    /// `RoomExecutionContext`, `CollabReadOnlyPreset`, `MemoryAccessPolicy::RoomIsolated`,
    /// and `DenyAllMutationsPermissionPort`.
    ///
    /// Security invariants:
    /// 1. Fail-closed on invalid `RoomExecutionContext` or attempt to reuse a non-collab session.
    /// 2. Never loads Global/Assistant private memory roots, MCP tools, orchestration tools,
    ///    Chief system context, or interactive permission/user-input escalation ports.
    /// 3. Re-applies a fresh `CollabReadOnlyPreset` (unwinding prior Memory2 scope) whenever
    ///    `RoomExecutionContext` changes (e.g., permission downgrade on `allow_project_memory_read`).
    /// 4. Awaits and returns the real `flint_kernel::KernelTurnOutcome` from the model execution loop.
    /// Resolve an explicit model configured for a mounted Collab assistant (if any).
    pub async fn resolve_collab_assistant_model(&self, assistant_id: &str) -> Option<String> {
        let trimmed = assistant_id.trim();
        if trimmed.is_empty() {
            return None;
        }
        let root = self.config_store.get_all().await;
        // 1. Check explicit subagent/assistant model selection
        if let Some(sel) = root
            .pointer(&format!(
                "/ai/agent_model_selections/subagents/builtin/{trimmed}/model_ref"
            ))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("inherit"))
        {
            return Some(sel.to_string());
        }
        // 2. Check personal assistant profile list (`assistants[]` or `app.assistants[]`)
        for ptr in ["/assistants", "/app/assistants"] {
            if let Some(arr) = root.pointer(ptr).and_then(Value::as_array) {
                for entry in arr {
                    let id = entry
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    if id == trimmed {
                        if let Some(m) = entry
                            .get("modelId")
                            .or_else(|| entry.get("model_id"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            return Some(m.to_string());
                        }
                    }
                }
            }
        }
        None
    }

    pub async fn run_collab_readonly_turn(
        &self,
        session_id: String,
        turn_id: Option<String>,
        user_text: String,
        model_id: Option<String>,
        room_ctx: flint_harness::RoomExecutionContext,
        events: DaemonEventBus,
    ) -> Result<flint_kernel::KernelTurnOutcome, String> {
        let session_id = session_id.trim().to_string();
        if !crate::sessions::is_collab_session_id(&session_id)
            || session_id.len() > 128
            || !session_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err("invalid collab session_id".to_string());
        }
        room_ctx.validate()?;
        let preset = flint_harness::CollabReadOnlyPreset::new(room_ctx.clone())?;

        // Serialize cold-open / context-reset transitions per session hash bucket (P0-R01, P0-R02).
        let _gate = self.selection_gate(&session_id).lock().await;

        let existing_sess = self
            .sessions
            .get(&session_id)
            .map(|e| Arc::clone(e.value()));

        let mut reuse_sess: Option<Arc<Mutex<KernelSession>>> = None;
        if let Some(existing) = existing_sess {
            let Some(prev_ctx) = self.collab_contexts.get(&session_id).map(|e| e.value().clone())
            else {
                return Err(
                    "refusing to reuse non-collab kernel session for a Collab Room turn"
                        .to_string(),
                );
            };
            if prev_ctx.room_id != room_ctx.room_id
                || prev_ctx.room_agent_id != room_ctx.room_agent_id
            {
                return Err(
                    "refusing to reuse collab session bound to a different room or agent"
                        .to_string(),
                );
            }
            if prev_ctx == room_ctx {
                reuse_sess = Some(existing);
            } else {
                // Hot downgrade or workspace change: evict old session & wipe old transcript so
                // previously authorized project memory or files NEVER persist into the new turn (P0-R01, P0-R02)!
                let _ = self.close_session_internal(&session_id);
                let old_dir = self.collab_session_dir(&session_id);
                let _ = fs::remove_dir_all(&old_dir);
            }
        }

        let sess = if let Some(existing) = reuse_sess {
            existing
        } else {
            let session_dir = self.collab_session_dir(&session_id);
            let domain_marker_path = session_dir.join("collab_domain.json");
            let expected_marker = json!({
                "domain": "collab_readonly",
                "roomId": room_ctx.room_id,
                "roomAgentId": room_ctx.room_agent_id,
                "workspaceRoot": room_ctx.workspace_root.to_string_lossy(),
                "allowProjectMemoryRead": room_ctx.allow_project_memory_read,
            });
            if domain_marker_path.is_file() {
                let on_disk = fs::read_to_string(&domain_marker_path)
                    .ok()
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok());
                match on_disk {
                    Some(ref v)
                        if v.get("domain").and_then(Value::as_str) == Some("collab_readonly")
                            && v.get("roomId").and_then(Value::as_str)
                                == Some(room_ctx.room_id.as_str())
                            && v.get("roomAgentId").and_then(Value::as_str)
                                == Some(room_ctx.room_agent_id.as_str()) =>
                    {
                        // If workspace or project-memory permission changed across restart, wipe history!
                        if v != &expected_marker {
                            let _ = fs::remove_dir_all(&session_dir);
                        }
                    }
                    _ => {
                        return Err(
                            "collab session domain marker mismatch; refusing to open"
                                .to_string(),
                        );
                    }
                }
            } else if session_dir.exists() {
                // Unmarked legacy directory: wipe rather than inheriting unverified history.
                let _ = fs::remove_dir_all(&session_dir);
            }
            fs::create_dir_all(&session_dir)
                .map_err(|e| format!("failed to prepare collab session dir: {e}"))?;
            atomic_write_json(&domain_marker_path, &expected_marker)
                .map_err(|e| format!("failed to persist collab domain marker: {e}"))?;

            // Resolve model strictly from catalog without touching private assistant memory.
            let mut cfg = KernelConfig {
                workdir: room_ctx.workspace_root.clone(),
                permission_policy: BashPermissionPolicy::AlwaysAsk,
                batch_read_files: false,
                ..KernelConfig::default()
            };
            let explicit_model = model_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(m) = explicit_model {
                let (resolved, _) = self.resolve_model_with_fallback(m).await?;
                resolved.apply_to(&mut cfg);
            } else if let Some(default_id) = self.catalog.default_model_id().await {
                if let Some(resolved) = self.catalog.resolve_model(&default_id).await {
                    resolved.apply_to(&mut cfg);
                } else {
                    return Err("no configured AI model available for collab room turn".to_string());
                }
            } else {
                return Err("no configured AI model available for collab room turn".to_string());
            }
            cfg.metadata
                .insert("collab_room_id".into(), room_ctx.room_id.clone());
            cfg.metadata
                .insert("collab_room_agent_id".into(), room_ctx.room_agent_id.clone());

            // Never attach ordinary user `session_store`, global `DaemonEventBus` bridges,
            // or `self.event_journals` to Collab sessions (BL-P0-1 / P0-R01).
            // Forward ONLY scrubbed streaming text deltas & tool names to local `collab://agent-status`.
            struct CollabStreamingEventSink {
                room_id: String,
                room_agent_id: String,
                session_id: String,
                workspace_root: PathBuf,
                room_memory_dir: PathBuf,
                events: DaemonEventBus,
            }
            #[async_trait]
            impl EventSinkPort for CollabStreamingEventSink {
                fn emit(&self, event: KernelEvent) {
                    match event {
                        KernelEvent::Stream(flint_kernel::providers::StreamEvent::TextDelta(delta))
                            if !delta.is_empty() =>
                        {
                            let mut clean = delta.replace(&self.session_id, "[redacted]");
                            for path in [&self.workspace_root, &self.room_memory_dir] {
                                if let Some(s) = path.to_str().filter(|s| s.len() >= 4) {
                                    clean = clean.replace(s, "[redacted-path]");
                                }
                            }
                            self.events.emit(
                                "collab://agent-status",
                                json!({
                                    "roomId": self.room_id,
                                    "roomAgentId": self.room_agent_id,
                                    "status": "streaming",
                                    "delta": clean,
                                }),
                            );
                        }
                        KernelEvent::ToolStarted { tool_name, .. } => {
                            self.events.emit(
                                "collab://agent-status",
                                json!({
                                    "roomId": self.room_id,
                                    "roomAgentId": self.room_agent_id,
                                    "status": "tool",
                                    "toolName": tool_name,
                                }),
                            );
                        }
                        _ => {}
                    }
                }
            }
            let event_sink: Arc<dyn EventSinkPort> = Arc::new(CollabStreamingEventSink {
                room_id: room_ctx.room_id.clone(),
                room_agent_id: room_ctx.room_agent_id.clone(),
                session_id: session_id.clone(),
                workspace_root: room_ctx.workspace_root.clone(),
                room_memory_dir: room_ctx.room_memory_dir.clone(),
                events: events.clone(),
            });
            // Capability-scoped, read-only, non-executing WorkspacePort bound strictly to room grant (P0-R02, P0-R03).
            let workspace_port = flint_harness::collab_workspace_port(&room_ctx)?;
            let ports = HostPorts {
                workspace: workspace_port,
                permissions: Arc::new(flint_harness::DenyAllMutationsPermissionPort),
                user_input: None,
                checkpoints: Arc::new(flint_kernel::NoopCheckpointPort),
                events: event_sink,
            };

            let mut session = KernelSession::open_with_session_id(
                &session_dir,
                Some(&session_id),
                flint_harness::COLLAB_READONLY_PRESET_ID,
                "",
                cfg,
                ports,
            )
            .map_err(|e| format!("failed to open collab kernel session: {e}"))?;

            HarnessRegistry::apply_preset_instance(&mut session, &preset).await?;

            // Guarantee zero MCP / Orchestration / Chief context scopes exist on this session.
            let _ = session
                .extensions()
                .unmount_scope(self.mcp_tool_scope, session.tools())
                .await;
            let _ = session
                .extensions()
                .unmount_scope(self.orchestration_tool_scope, session.tools())
                .await;
            let _ = session
                .extensions()
                .unmount_scope(self.chief_context_scope, session.tools())
                .await;
            let _ = session
                .extensions()
                .unmount_scope(self.session_context_scope, session.tools())
                .await;

            let queue = session.queue();
            let arc_sess = Arc::new(Mutex::new(session));
            self.collab_contexts.insert(session_id.clone(), room_ctx);
            self.queues.insert(session_id.clone(), queue);
            self.sessions.insert(session_id.clone(), Arc::clone(&arc_sess));
            arc_sess
        };
        drop(_gate);

        self.touch_session(&session_id);
        let effective_turn_id = turn_id
            .filter(|id| !id.trim().is_empty())
            .unwrap_or_else(|| format!("collab_turn_{}", uuid::Uuid::new_v4().simple()));

        let mut guard = sess.lock().await;
        // Re-verify invariant before executing the turn.
        if guard.preset_id() != flint_harness::COLLAB_READONLY_PRESET_ID {
            return Err("collab session preset invariant violated; refusing turn".to_string());
        }
        let outcome = guard
            .submit_turn_with_id(Some(effective_turn_id), user_text, Vec::new())
            .await;
        Ok(outcome)
    }

    /// Execute a host-controlled Collab Room L2 SandboxWrite turn hard-locked to the room's
    /// isolated managed worktree (Phase 2 Lane 2; `kernel/` narrow extension).
    ///
    /// Security invariants (mirrors `run_collab_readonly_turn`):
    /// 1. Fail-closed on invalid `RoomExecutionContext` or empty worktree root — the execution
    ///    root is ALWAYS the isolated worktree, never the main checkout.
    /// 2. `CollabSandboxWritePreset` registers only the frozen L1+L2 allowlist tools
    ///    (read tools + `Write`/`Edit` + room-isolated memory), a confined `WorkspacePort`,
    ///    and `DenyAllMutationsPermissionPort` (never interactive escalation).
    /// 3. Memory policy stays `RoomIsolated` unless the host marks the agent
    ///    `self_owned_trusted` (then the owner's own local memory policy applies).
    /// 4. Evicts + wipes the session whenever the context or preset (L1↔L2) changes.
    pub async fn run_collab_sandbox_write_turn(
        &self,
        session_id: String,
        turn_id: Option<String>,
        user_text: String,
        model_id: Option<String>,
        room_ctx: flint_harness::RoomExecutionContext,
        events: DaemonEventBus,
        memory_cfg: flint_harness::Memory2ExtensionConfig,
    ) -> Result<flint_kernel::KernelTurnOutcome, String> {
        use crate::kernel::collab_sandbox::{
            CollabSandboxWritePreset, COLLAB_SANDBOX_WRITE_PRESET_ID,
        };
        let session_id = session_id.trim().to_string();
        if !crate::sessions::is_collab_session_id(&session_id)
            || session_id.len() > 128
            || !session_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err("invalid collab session_id".to_string());
        }
        room_ctx.validate()?;
        if room_ctx.workspace_root.as_os_str().is_empty() {
            return Err("L2 SandboxWrite requires a bound isolated room worktree".to_string());
        }
        let preset = CollabSandboxWritePreset::new(room_ctx.clone(), memory_cfg)?;

        let _gate = self.selection_gate(&session_id).lock().await;
        let existing_sess = self
            .sessions
            .get(&session_id)
            .map(|e| Arc::clone(e.value()));

        let mut reuse_sess: Option<Arc<Mutex<KernelSession>>> = None;
        if let Some(existing) = existing_sess {
            let Some(prev_ctx) = self.collab_contexts.get(&session_id).map(|e| e.value().clone())
            else {
                return Err(
                    "refusing to reuse non-collab kernel session for a Collab Room turn"
                        .to_string(),
                );
            };
            if prev_ctx.room_id != room_ctx.room_id
                || prev_ctx.room_agent_id != room_ctx.room_agent_id
            {
                return Err(
                    "refusing to reuse collab session bound to a different room or agent"
                        .to_string(),
                );
            }
            let live_preset = existing.lock().await.preset_id().to_string();
            if prev_ctx == room_ctx && live_preset == COLLAB_SANDBOX_WRITE_PRESET_ID {
                reuse_sess = Some(existing);
            } else {
                // Context change or L1<->L2 tier switch: evict & wipe (never leak prior access).
                let _ = self.close_session_internal(&session_id);
                let old_dir = self.collab_session_dir(&session_id);
                let _ = fs::remove_dir_all(&old_dir);
            }
        }

        let sess = if let Some(existing) = reuse_sess {
            existing
        } else {
            let session_dir = self.collab_session_dir(&session_id);
            let domain_marker_path = session_dir.join("collab_domain.json");
            let expected_marker = json!({
                "domain": "collab_sandbox_write",
                "roomId": room_ctx.room_id,
                "roomAgentId": room_ctx.room_agent_id,
                "worktreeRoot": room_ctx.workspace_root.to_string_lossy(),
                "allowProjectMemoryRead": room_ctx.allow_project_memory_read,
            });
            if domain_marker_path.is_file() {
                let on_disk = fs::read_to_string(&domain_marker_path)
                    .ok()
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok());
                match on_disk {
                    Some(ref v)
                        if v.get("domain").and_then(Value::as_str)
                            == Some("collab_sandbox_write")
                            && v.get("roomId").and_then(Value::as_str)
                                == Some(room_ctx.room_id.as_str())
                            && v.get("roomAgentId").and_then(Value::as_str)
                                == Some(room_ctx.room_agent_id.as_str()) =>
                    {
                        if v != &expected_marker {
                            let _ = fs::remove_dir_all(&session_dir);
                        }
                    }
                    _ => {
                        return Err(
                            "collab session domain marker mismatch; refusing to open".to_string()
                        );
                    }
                }
            } else if session_dir.exists() {
                let _ = fs::remove_dir_all(&session_dir);
            }
            fs::create_dir_all(&session_dir)
                .map_err(|e| format!("failed to prepare collab sandbox session dir: {e}"))?;
            atomic_write_json(&domain_marker_path, &expected_marker)
                .map_err(|e| format!("failed to persist collab domain marker: {e}"))?;

            let mut cfg = KernelConfig {
                // Hard boundary: the kernel workdir is the isolated worktree, never main.
                workdir: room_ctx.workspace_root.clone(),
                permission_policy: BashPermissionPolicy::AlwaysAsk,
                batch_read_files: false,
                ..KernelConfig::default()
            };
            let explicit_model = model_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(m) = explicit_model {
                let (resolved, _) = self.resolve_model_with_fallback(m).await?;
                resolved.apply_to(&mut cfg);
            } else if let Some(default_id) = self.catalog.default_model_id().await {
                if let Some(resolved) = self.catalog.resolve_model(&default_id).await {
                    resolved.apply_to(&mut cfg);
                } else {
                    return Err("no configured AI model available for collab room turn".to_string());
                }
            } else {
                return Err("no configured AI model available for collab room turn".to_string());
            }
            cfg.metadata
                .insert("collab_room_id".into(), room_ctx.room_id.clone());
            cfg.metadata
                .insert("collab_room_agent_id".into(), room_ctx.room_agent_id.clone());
            cfg.metadata
                .insert("collab_domain".into(), "sandbox_write".into());

            struct CollabStreamingEventSink {
                room_id: String,
                room_agent_id: String,
                session_id: String,
                workspace_root: PathBuf,
                room_memory_dir: PathBuf,
                events: DaemonEventBus,
            }
            #[async_trait]
            impl EventSinkPort for CollabStreamingEventSink {
                fn emit(&self, event: KernelEvent) {
                    match event {
                        KernelEvent::Stream(flint_kernel::providers::StreamEvent::TextDelta(delta))
                            if !delta.is_empty() =>
                        {
                            let mut clean = delta.replace(&self.session_id, "[redacted]");
                            for path in [&self.workspace_root, &self.room_memory_dir] {
                                if let Some(s) = path.to_str().filter(|s| s.len() >= 4) {
                                    clean = clean.replace(s, "[redacted-path]");
                                }
                            }
                            self.events.emit(
                                "collab://agent-status",
                                json!({
                                    "roomId": self.room_id,
                                    "roomAgentId": self.room_agent_id,
                                    "status": "streaming",
                                    "delta": clean,
                                }),
                            );
                        }
                        KernelEvent::ToolStarted { tool_name, .. } => {
                            self.events.emit(
                                "collab://agent-status",
                                json!({
                                    "roomId": self.room_id,
                                    "roomAgentId": self.room_agent_id,
                                    "status": "tool",
                                    "toolName": tool_name,
                                }),
                            );
                        }
                        _ => {}
                    }
                }
            }
            let event_sink: Arc<dyn EventSinkPort> = Arc::new(CollabStreamingEventSink {
                room_id: room_ctx.room_id.clone(),
                room_agent_id: room_ctx.room_agent_id.clone(),
                session_id: session_id.clone(),
                workspace_root: room_ctx.workspace_root.clone(),
                room_memory_dir: room_ctx.room_memory_dir.clone(),
                events: events.clone(),
            });
            let ports = HostPorts {
                workspace: Arc::new(flint_kernel::LocalWorkspacePort::new(
                    room_ctx.workspace_root.clone(),
                )),
                permissions: Arc::new(flint_harness::DenyAllMutationsPermissionPort),
                user_input: None,
                checkpoints: Arc::new(flint_kernel::NoopCheckpointPort),
                events: event_sink,
            };

            let mut session = KernelSession::open_with_session_id(
                &session_dir,
                Some(&session_id),
                COLLAB_SANDBOX_WRITE_PRESET_ID,
                "",
                cfg,
                ports,
            )
            .map_err(|e| format!("failed to open collab sandbox kernel session: {e}"))?;

            HarnessRegistry::apply_preset_instance(&mut session, &preset).await?;

            // Guarantee zero MCP / Orchestration / Chief context scopes exist on this session.
            let _ = session
                .extensions()
                .unmount_scope(self.mcp_tool_scope, session.tools())
                .await;
            let _ = session
                .extensions()
                .unmount_scope(self.orchestration_tool_scope, session.tools())
                .await;
            let _ = session
                .extensions()
                .unmount_scope(self.chief_context_scope, session.tools())
                .await;
            let _ = session
                .extensions()
                .unmount_scope(self.session_context_scope, session.tools())
                .await;

            let queue = session.queue();
            let arc_sess = Arc::new(Mutex::new(session));
            self.collab_contexts.insert(session_id.clone(), room_ctx);
            self.queues.insert(session_id.clone(), queue);
            self.sessions.insert(session_id.clone(), Arc::clone(&arc_sess));
            arc_sess
        };
        drop(_gate);

        self.touch_session(&session_id);
        let effective_turn_id = turn_id
            .filter(|id| !id.trim().is_empty())
            .unwrap_or_else(|| format!("collab_turn_{}", uuid::Uuid::new_v4().simple()));

        let mut guard = sess.lock().await;
        if guard.preset_id() != COLLAB_SANDBOX_WRITE_PRESET_ID {
            return Err("collab sandbox session preset invariant violated; refusing turn".to_string());
        }
        let outcome = guard
            .submit_turn_with_id(Some(effective_turn_id), user_text, Vec::new())
            .await;
        Ok(outcome)
    }

    pub fn steer_turn(
        &self,
        session_id: &str,
        text: String,
        images: Vec<Value>,
    ) -> Result<String, String> {
        self.deny_if_collab_session(session_id)?;
        let q = self
            .queues
            .get(session_id)
            .ok_or_else(|| format!("kernel session `{session_id}` is not open"))?;
        self.touch_session(session_id);
        Ok(q.push_steering(text, images))
    }

    /// Atomically submit a mid-turn steering directive only while the active turn is still
    /// accepting steering. Returns `Ok(None)` if the turn is already closing or idle.
    pub fn try_steer_turn(
        &self,
        session_id: &str,
        text: String,
        images: Vec<Value>,
    ) -> Result<Option<String>, String> {
        self.deny_if_collab_session(session_id)?;
        let q = self
            .queues
            .get(session_id)
            .ok_or_else(|| format!("kernel session `{session_id}` is not open"))?;
        self.touch_session(session_id);
        Ok(q.try_push_steering(text, images))
    }

    pub fn queue_follow_up(
        &self,
        session_id: &str,
        text: String,
        images: Vec<Value>,
    ) -> Result<String, String> {
        self.deny_if_collab_session(session_id)?;
        let q = self
            .queues
            .get(session_id)
            .ok_or_else(|| format!("kernel session `{session_id}` is not open"))?;
        self.touch_session(session_id);
        Ok(q.push_follow_up(text, images))
    }

    pub fn cancel_turn(&self, session_id: &str) -> Result<(), String> {
        self.deny_if_collab_session(session_id)?;
        let q = self
            .queues
            .get(session_id)
            .ok_or_else(|| format!("kernel session `{session_id}` is not open"))?;
        q.cancel();
        self.permission_broker
            .clear_active_turn_mode(session_id, None);
        self.permission_broker
            .cancel_session_pending(session_id, "cancelled by user");
        self.user_input_broker.cancel_session_pending(session_id);
        Ok(())
    }

    pub fn compact_session(
        &self,
        session_id: &str,
        turn_id: Option<String>,
    ) -> Result<(String, bool), String> {
        self.deny_if_collab_session(session_id)?;
        let sess = self
            .sessions
            .get(session_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| format!("kernel session `{session_id}` is not open"))?;
        self.touch_session(session_id);
        let accepted_turn_id = turn_id
            .filter(|id| !id.trim().is_empty())
            .unwrap_or_else(|| format!("compact_{}", uuid::Uuid::new_v4().simple()));
        if self.active_turn_id(session_id).as_deref() == Some(accepted_turn_id.as_str()) {
            return Ok((accepted_turn_id, false));
        }
        if self.is_session_busy(session_id) {
            return Err("Session is busy; cannot compact during another operation".into());
        }
        let mut guard = sess.try_lock_owned().map_err(|_| "Session is busy; cannot compact during another operation")?;
        if guard.tree().active_branch().iter().any(|e| e.turn_id.as_deref() == Some(&accepted_turn_id)
            && matches!(e.kind, flint_kernel::SessionEntryKind::Compaction { .. })) {
            return Ok((accepted_turn_id, true));
        }
        let epoch = guard.queue().cancel_epoch();
        let task_turn_id = accepted_turn_id.clone();
        let pending = self.bridges.get(session_id).map(|b| b.begin_pending_turn(Some(&task_turn_id)));
        let configs = Arc::clone(&self.config_store);
        tokio::spawn(async move {
            let _pending = pending;
            let prefs = configs.get_path(Some("ai.compaction")).await.ok();
            if let Err(e) = guard.apply_desktop_compaction(prefs.as_ref(), None) { log::warn!("{e}"); }
            // The kernel always publishes terminal events (including a no-op or rejection).
            let _ = guard.compact_with_epoch(task_turn_id, "manual", epoch).await;
        });
        Ok((accepted_turn_id, false))
    }

    /// 查询会话当前已显式选择的内置 preset（优先内存态，其次已打开会话的 preset_id）。
    pub async fn active_or_selected_preset(&self, session_id: &str) -> Option<String> {
        if let Some(selected) = self.session_mode_selections.get(session_id) {
            return Some(selected.value().clone());
        }
        let sess = self.sessions.get(session_id).map(|e| Arc::clone(e.value()))?;
        let guard = sess.lock().await;
        Some(guard.preset_id().to_string())
    }

    pub async fn switch_preset(
        &self,
        session_id: &str,
        preset_id: &str,
    ) -> Result<KernelSessionSummary, String> {
        self.deny_if_collab_session(session_id)?;
        let normalized = map_agent_type_to_preset(preset_id);
        if normalized == flint_harness::COLLAB_READONLY_PRESET_ID {
            return Err(
                "cannot switch preset into or out of a collab-isolated session".to_string(),
            );
        }
        self.session_mode_selections
            .insert(session_id.to_string(), normalized.clone());
        let _ = self
            .session_store
            .persist_session_mode_selection(
                crate::sessions::SessionScope::default(),
                session_id,
                &normalized,
            )
            .await;

        let sess = self
            .sessions
            .get(session_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| format!("kernel session `{session_id}` is not open"))?;
        let mut guard = sess.lock().await;
        // 幂等早退：目标 preset 与当前一致时不重建工具与扩展，避免重置 Memory2/Todo 状态。
        if guard.preset_id() == normalized {
            return Ok(summarize(session_id, &guard));
        }
        self.registry
            .apply_to_session(&mut guard, &normalized)
            .await?;
        let attached_orch = self.orchestration_hook.lock().ok().and_then(|g| g.clone());
        Self::sync_orchestration_tools_into_session(
            &attached_orch,
            self.orchestration_tool_scope,
            &mut guard,
        );
        Self::sync_image_generation_tool_into_session(
            &self.config_store,
            &self.registry,
            self.image_tool_scope,
            &mut guard,
        )
        .await;
        Ok(summarize(session_id, &guard))
    }

    pub async fn switch_model(
        &self,
        session_id: &str,
        model_id: &str,
    ) -> Result<KernelSessionSummary, String> {
        self.switch_model_with_events(session_id, model_id, None)
            .await
    }

    pub async fn switch_model_with_events(
        &self,
        session_id: &str,
        model_id: &str,
        events: Option<&DaemonEventBus>,
    ) -> Result<KernelSessionSummary, String> {
        self.deny_if_collab_session(session_id)?;
        let (resolved, fell_back_from) = self.resolve_model_with_fallback(model_id).await?;
        let sess = self
            .sessions
            .get(session_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| format!("kernel session `{session_id}` is not open"))?;
        let mut guard = sess.lock().await;
        let prev_reasoning = guard.config().reasoning_effort.clone().or_else(|| {
            self.session_model_selections
                .get(session_id)
                .and_then(|s| s.value().reasoning_preset.clone())
        });
        let resolved_id = resolved.id.clone();
        let provider = resolved.provider;
        let model_name = resolved.model_name.clone();
        resolved.apply_to(guard.config_mut());

        let support = self.catalog.reasoning_preset_support(&resolved_id).await;
        if let Some(prev_preset) = prev_reasoning {
            if !support.supports(&prev_preset) {
                guard.config_mut().reasoning_effort = None;
                if let Some(mut sel) = self.session_model_selections.get_mut(session_id) {
                    sel.reasoning_preset = None;
                }
                if let Some(bus) = events {
                    self.emit_session_reasoning_preset_auto_cleared(
                        bus,
                        session_id,
                        &prev_preset,
                        &format!(
                            "Reasoning preset `{prev_preset}` is not supported by model `{resolved_id}`"
                        ),
                    );
                }
            } else if guard.config().reasoning_effort.is_none() {
                guard.config_mut().reasoning_effort = Some(prev_preset);
            }
        }

        if let (Some(prev_model), Some(bus)) = (fell_back_from, events) {
            self.emit_session_model_fallback_applied(
                bus,
                session_id,
                &prev_model,
                &resolved_id,
                &format!(
                    "Configured model `{prev_model}` is unavailable; fell back to `{resolved_id}`"
                ),
            );
        }

        guard.switch_model(provider, model_name);
        Ok(summarize(session_id, &guard))
    }

    pub async fn get_tree(&self, session_id: &str) -> Result<Vec<TreeNodeSummary>, String> {
        self.deny_if_collab_session(session_id)?;
        if let Some(sess) = self.sessions.get(session_id).map(|e| Arc::clone(e.value())) {
            self.touch_session(session_id);
            let guard = sess.lock().await;
            return Ok(guard.tree().tree_summary());
        }
        let tree_path = self.sessions_root.join(session_id).join("session.jsonl");
        let summary: Option<Vec<TreeNodeSummary>> = tokio::task::spawn_blocking(move || {
            if tree_path.is_file() {
                let tree = SessionTree::load(&tree_path)
                    .map_err(|e| format!("failed to load session tree: {e}"))?;
                Ok::<Option<Vec<TreeNodeSummary>>, String>(Some(tree.tree_summary()))
            } else {
                Ok(None)
            }
        })
        .await
        .map_err(|e| format!("failed to load session tree task: {e}"))??;
        summary.ok_or_else(|| format!("kernel session `{session_id}` is not open"))
    }

    pub async fn switch_branch(
        &self,
        session_id: &str,
        target_entry_id: &str,
        branch_summary: Option<String>,
    ) -> Result<KernelSessionSummary, String> {
        self.switch_branch_with_events(session_id, target_entry_id, branch_summary, None)
            .await
    }

    /// Switches the active `SessionTree` branch for `session_id`, transparently
    /// rehydrating cold/evicted sessions from `<sessions_root>/<session_id>/session.jsonl`,
    /// persisting branch metadata to disk, and emitting `agentic://session-history-changed`
    /// + `agentic://session-state-changed` so the frontend immediately syncs.
    pub async fn switch_branch_with_events(
        &self,
        session_id: &str,
        target_entry_id: &str,
        branch_summary: Option<String>,
        events: Option<DaemonEventBus>,
    ) -> Result<KernelSessionSummary, String> {
        let sid = session_id.trim();
        self.deny_if_collab_session(sid)?;
        validate_session_id(sid)?;
        if self.is_session_busy(sid) {
            return Err("Cannot switch branch while session is busy".to_string());
        }

        // Rehydrate cold/evicted session from persisted `session.jsonl` if not in RAM cache.
        let mut was_cold = false;
        let sess = if let Some(live) = self.sessions.get(sid).map(|e| Arc::clone(e.value())) {
            live
        } else {
            was_cold = true;
            let tree_path = self.sessions_root.join(sid).join("session.jsonl");
            let hydrated_meta = tokio::task::spawn_blocking(move || {
                if !tree_path.is_file() {
                    return Ok::<Option<(Option<String>, Option<String>, Option<String>)>, String>(
                        None,
                    );
                }
                let tree = SessionTree::load(&tree_path)
                    .map_err(|e| format!("failed to load session tree: {e}"))?;
                let mut workspace_hint: Option<String> = None;
                let mut preset_id: Option<String> = None;
                let mut model_id: Option<String> = None;
                for node in tree.active_branch() {
                    match &node.kind {
                        SessionEntryKind::SessionHeader {
                            workspace_hint: ws,
                            preset_id: header_preset,
                            ..
                        } => {
                            if !ws.trim().is_empty() {
                                workspace_hint = Some(ws.clone());
                            }
                            if !header_preset.trim().is_empty() {
                                preset_id = Some(header_preset.clone());
                            }
                        }
                        SessionEntryKind::ModeSwitch { to_preset, .. } => {
                            if !to_preset.trim().is_empty() {
                                preset_id = Some(to_preset.clone());
                            }
                        }
                        SessionEntryKind::ModelSwitch { model_id: mid, .. } => {
                            if !mid.trim().is_empty() {
                                model_id = Some(mid.clone());
                            }
                        }
                        _ => {}
                    }
                }
                Ok(Some((workspace_hint, preset_id, model_id)))
            })
            .await
            .map_err(|e| format!("failed to load session tree task: {e}"))??;

            let Some((workspace_hint, preset_id, disk_model)) = hydrated_meta else {
                return Err(format!("kernel session `{sid}` is not open"));
            };

            let resolvable_model = match disk_model {
                Some(ref mid) if self.catalog.resolve_model(mid).await.is_some() => Some(mid.clone()),
                _ => None,
            };
            let open_bus = events.clone().unwrap_or_else(|| DaemonEventBus::new(16));
            self.open_session(
                OpenKernelSessionRequest {
                    session_id: sid.to_string(),
                    workspace_path: workspace_hint,
                    workspace_id: None,
                    remote_connection_id: None,
                    preset_id,
                    model_id: resolvable_model,
                    reasoning_effort: None,
                    service_tier: None,
                    permission_policy: None,
                    assistant_id: None,
                    is_assistant_workspace: None,
                    inject_chief_context: None,
                    legacy_session_dir: None,
                },
                open_bus,
            )
            .await?;

            self.sessions
                .get(sid)
                .map(|e| Arc::clone(e.value()))
                .ok_or_else(|| format!("failed to rehydrate kernel session `{sid}`"))?
        };

        self.touch_session(sid);
        let summary = {
            let mut guard = sess.lock().await;
            guard
                .switch_branch(target_entry_id, branch_summary)
                .await
                .map_err(|e| e.to_string())?;
            summarize(sid, &guard)
        };

        // Persist updated branch metadata alongside `session.jsonl` (`LeafPointer` is already
        // flushed by `SessionTree::switch_branch`).
        let branch_meta_path = self.sessions_root.join(sid).join(".state").join("branch.json");
        let branch_meta_payload = json!({
            "sessionId": sid,
            "activeLeafId": summary.active_leaf_id,
            "entryCount": summary.entry_count,
            "updatedAtMs": now_unix_ms(),
        });
        let _ = tokio::task::spawn_blocking(move || {
            let _ = atomic_write_json(&branch_meta_path, &branch_meta_payload);
        })
        .await;

        // Ensure UI immediately syncs history & idle state on the active event bus.
        if let Some(bus) = events.as_ref() {
            if !was_cold {
                // On hot sessions whose bridge may belong to a prior bus, ensure caller's bus
                // also receives `agentic://session-history-changed`.
                bus.emit(
                    "agentic://session-history-changed",
                    json!({
                        "sessionId": sid,
                        "settledTurnId": Value::Null,
                    }),
                );
            }
            bus.emit(
                "agentic://session-state-changed",
                json!({
                    "sessionId": sid,
                    "newState": "Idle",
                }),
            );
        } else if let Some(bridge) = self.bridges.get(sid) {
            bridge.emit_raw_event(
                "agentic://session-state-changed",
                json!({
                    "sessionId": sid,
                    "newState": "Idle",
                }),
            );
        }

        Ok(summary)
    }

    pub async fn list_sessions(&self) -> Vec<KernelSessionSummary> {
        let mut results = Vec::new();
        let mut seen = HashSet::new();

        // 1. Live in-memory sessions (strictly excluding Collab-isolated sessions, P0-R01).
        let live: Vec<(String, Arc<Mutex<KernelSession>>)> = self
            .sessions
            .iter()
            .filter(|entry| {
                !crate::sessions::is_internal_runtime_session_id(entry.key())
                    && !self.collab_contexts.contains_key(entry.key())
            })
            .map(|entry| (entry.key().clone(), Arc::clone(entry.value())))
            .collect();
        for (sid, sess) in live {
            let guard = sess.lock().await;
            seen.insert(sid.clone());
            results.push(summarize(&sid, &guard));
        }

        // 2. Persisted JSONL sessions on disk not yet opened in memory.
        let sessions_root = self.sessions_root.clone();
        let disk_results = tokio::task::spawn_blocking(move || {
            let mut disk_entries = Vec::new();
            let Ok(entries) = fs::read_dir(&sessions_root) else {
                return disk_entries;
            };
            for ent in entries.flatten() {
                let path = ent.path();
                if !path.is_dir() {
                    continue;
                }
                let Some(sid) = ent.file_name().to_str().map(ToString::to_string) else {
                    continue;
                };
                if seen.contains(&sid) || crate::sessions::is_internal_runtime_session_id(&sid) {
                    continue;
                }
                let jsonl = path.join("session.jsonl");
                if !jsonl.is_file() {
                    continue;
                }
                if let Ok(tree) = SessionTree::load(&jsonl) {
                    let mut preset_id = "standard".to_string();
                    let mut model = String::new();
                    let mut provider = ProviderKind::OpenAiResponses.as_str().to_string();

                    for node in tree.active_branch() {
                        match &node.kind {
                            SessionEntryKind::SessionHeader {
                                preset_id: header_preset,
                                ..
                            } => {
                                preset_id = header_preset.clone();
                            }
                            SessionEntryKind::ModeSwitch { to_preset, .. } => {
                                preset_id = to_preset.clone();
                            }
                            SessionEntryKind::ModelSwitch {
                                provider: p,
                                model_id,
                            } => {
                                provider = p.as_str().to_string();
                                model = model_id.clone();
                            }
                            _ => {}
                        }
                    }

                    seen.insert(sid.clone());
                    disk_entries.push(KernelSessionSummary {
                        session_id: sid,
                        preset_id,
                        model,
                        provider,
                        active_leaf_id: tree.active_leaf_id().map(ToString::to_string),
                        entry_count: tree.len(),
                    });
                }
            }
            disk_entries
        })
        .await
        .unwrap_or_default();

        results.extend(disk_results);
        results.sort_by(|a, b| a.session_id.cmp(&b.session_id));
        results
    }

    fn selection_gate(&self, session_id: &str) -> &Mutex<()> {
        use std::hash::{Hash, Hasher};
        let mut hash = std::hash::DefaultHasher::new();
        session_id.hash(&mut hash);
        &self.cold_open[hash.finish() as usize % self.cold_open.len()]
    }

    pub async fn update_session_model_selection(
        &self,
        session_id: &str,
        model_id: &str,
        reasoning_preset: Option<Option<String>>,
        routing_mode: Option<String>,
    ) -> Result<Value, String> {
        self.update_session_model_selection_with_events(
            session_id,
            model_id,
            reasoning_preset,
            routing_mode,
            None,
        )
        .await
    }

    pub async fn update_session_model_selection_with_events(
        &self,
        session_id: &str,
        model_id: &str,
        reasoning_preset: Option<Option<String>>,
        routing_mode: Option<String>,
        events: Option<&DaemonEventBus>,
    ) -> Result<Value, String> {
        self.deny_if_collab_session(session_id)?;
        self.update_scoped_model_selection(
            Default::default(),
            session_id,
            model_id,
            Default::default(),
            reasoning_preset,
            routing_mode,
            None,
            events,
        )
        .await
    }

    /// Observe the scoped execution record, not the default for future sessions.
    pub(crate) async fn read_native_model_target(
        &self,
        scope: crate::sessions::SessionScope,
        sid: &str,
    ) -> Result<crate::ai_tools::SessionModelTarget, String> {
        use crate::ai_tools::{ModelPoolBinding, ModelSelection, SessionModelTarget};
        let _guard = self.selection_gate(sid).lock().await;
        let (owner, record) = self.session_store.native_selection_record(scope, sid).await?;
        let cached = self.checked_native_cache(sid, owner.as_deref())?;
        if record.is_none() && cached.is_none() {
            return Err("Session not found in the selected workspace".into());
        }
        let meta = record.as_ref();
        let saved = NativeExecutionSelection::from_metadata(meta);
        let model_ref = saved
            .model
            .or_else(|| cached.as_ref().map(|s| s.model_id.clone()))
            .unwrap_or_else(|| "primary".into());
        let binding = meta
            .and_then(|m| m.custom_metadata.as_ref()?.get("modelPoolBinding"))
            .map(|v| serde_json::from_value::<ModelPoolBinding>(v.clone()))
            .transpose()
            .map_err(|e| e.to_string())?;
        let selection = if let Some(b) = &binding {
            if b.model_id != model_ref {
                return Err("Model pool binding does not match the session deployment".into());
            }
            ModelSelection::Pool {
                pool_id: b.pool_id.clone(),
            }
        } else {
            ModelSelection::Model {
                model_ref: model_ref.clone(),
            }
        };
        let mut reasoning_preset = None;
        let mut reasoning_model_id = None;
        if binding.is_none() {
            let (effort, bound) = if meta.is_some() {
                (
                    saved.reasoning.as_deref(),
                    NativeExecutionSelection::effort_owner(meta),
                )
            } else {
                (
                    cached.as_ref().and_then(|s| s.reasoning_preset.as_deref()),
                    Some(model_ref.as_str()),
                )
            };
            if let (Some(id), Some(bound)) = (effort, bound) {
                if self
                    .catalog
                    .resolve_model(&model_ref)
                    .await
                    .is_some_and(|m| m.id == bound)
                {
                    reasoning_preset = self
                        .catalog
                        .reasoning_preset_support(bound)
                        .await
                        .canonical(id);
                    reasoning_model_id = reasoning_preset.as_ref().map(|_| bound.to_owned());
                }
            }
        }
        Ok(SessionModelTarget {
            session_id: sid.to_owned(),
            selection,
            reasoning_preset,
            reasoning_model_id,
            binding,
        })
    }

    pub(crate) async fn update_scoped_model_selection(
        &self,
        scope: crate::sessions::SessionScope,
        session_id: &str,
        model_id: &str,
        guard: SelectionGuard<'_>,
        reasoning_preset: Option<Option<String>>,
        routing_mode: Option<String>,
        mut pool_binding: Option<crate::ai_tools::ModelPoolBinding>,
        events: Option<&DaemonEventBus>,
    ) -> Result<Value, String> {
        let sid = session_id.trim();
        if sid.is_empty() {
            return Err("sessionId is required".to_string());
        }
        let clean_model = model_id.trim().to_string();
        if clean_model.is_empty() {
            return Err("modelName or modelId is required".to_string());
        }

        // Serialize a selection's check, disk update and live-cache update with
        // other setters (and a cold open) for the same session.
        let _selection_guard = self.selection_gate(sid).lock().await;
        let mut normalized_reasoning = reasoning_preset.as_ref().and_then(|opt| {
            opt.as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
        });

        let resolved_model = self.catalog.resolve_model(&clean_model).await;
        let is_alias = matches!(
            clean_model.to_ascii_lowercase().as_str(),
            "auto" | "primary" | "fast" | "default"
        );
        if resolved_model.is_none()
            && !is_alias
            && self.catalog.default_model_id().await.is_some()
        {
            return Err(format!("unable to resolve configured model `{clean_model}`"));
        }

        // Check whether the resulting reasoning preset is supported by the target model;
        // auto-clear it and emit `agentic://session-reasoning-preset-auto-cleared` if not.
        let (owner, metadata) = self
            .session_store
            .native_selection_record(scope.clone(), sid)
            .await?;
        let cached = self.checked_native_cache(sid, owner.as_deref())?;
        let saved = NativeExecutionSelection::from_metadata(metadata.as_ref());
        let prev_model = saved
            .model
            .as_deref()
            .or_else(|| cached.as_ref().map(|s| s.model_id.as_str()));
        let prev_deployment = cached
            .as_ref()
            .map(|s| s.model_id.as_str())
            .or_else(|| NativeExecutionSelection::effort_owner(metadata.as_ref()));
        let prev_reasoning = cached
            .as_ref()
            .map(|s| s.reasoning_preset.clone())
            .unwrap_or(saved.reasoning);
        if guard.require_target && metadata.is_none() && cached.is_none() {
            return Err("Session not found in the selected workspace".into());
        }
        if let Some(expected) = guard.model {
            if metadata
                .as_ref()
                .and_then(|m| m.custom_metadata.as_ref()?.get("modelPoolBinding"))
                .is_some()
            {
                return Err("Session model changed to a model pool".into());
            }
            let previous = prev_model.unwrap_or("primary");
            if previous != expected
                && (guard.deployment.is_some()
                    || !self
                        .catalog
                        .resolve_model(previous)
                        .await
                        .zip(self.catalog.resolve_model(expected).await)
                        .is_some_and(|(old, wanted)| old.id == wanted.id))
            {
                return Err("Session model changed before applying reasoning".into());
            }
        }
        let model_key = resolved_model
            .as_ref()
            .map(|m| m.id.as_str())
            .unwrap_or(&clean_model);
        if guard
            .deployment
            .is_some_and(|expected| resolved_model.as_ref().map(|m| m.id.as_str()) != Some(expected))
        {
            return Err(
                "Draft or session model deployment changed before applying reasoning".into(),
            );
        }
        let switched = prev_deployment.is_some_and(|id| id != model_key);
        if reasoning_preset.is_none() && !switched {
            normalized_reasoning = prev_reasoning;
        }
        let mut auto_cleared_preset = None;
        if let Some(candidate) = normalized_reasoning.as_deref() {
            let support = self.catalog.reasoning_preset_support(model_key).await;
            let canonical = support.canonical(candidate);
            if canonical.is_none() {
                if reasoning_preset.is_some()
                    && support
                        .supported_presets
                        .as_ref()
                        .is_some_and(|list| !list.is_empty())
                {
                    return Err(format!(
                        "Unsupported reasoning preset `{candidate}` for model `{model_key}`"
                    ));
                }
                auto_cleared_preset = Some(candidate.to_owned());
            }
            normalized_reasoning = canonical;
        }
        if let Some(binding) = pool_binding.as_mut() {
            if metadata.is_none() {
                return Err("A pool binding needs a persisted session target".into());
            }
            if resolved_model.as_ref().map(|m| &m.id) != Some(&binding.model_id) {
                return Err("Model pool member is not an available deployment".into());
            }
            binding.generation = metadata
                .as_ref()
                .and_then(|m| {
                    m.custom_metadata
                        .as_ref()?
                        .get("modelPoolBinding")?
                        .get("generation")?
                        .as_u64()
                })
                .unwrap_or(0)
                .saturating_add(1);
        }
        let persist_reasoning_arg = Some(normalized_reasoning.clone());

        // Persist selection to on-disk metadata.json before mutating in-memory
        // caches so un-opened sessions retain model & reasoning changes across restarts.
        let live_only = metadata.is_none()
            && owner.is_some()
            && cached.as_ref().and_then(|s| s.owner.as_ref()) == owner.as_ref()
            && self.has_session(sid);
        if !live_only {
            self.session_store
                .persist_session_model_selection(
                    scope,
                    sid,
                    &clean_model,
                    model_key,
                    persist_reasoning_arg.clone(),
                    routing_mode.clone(),
                    pool_binding.clone(),
                )
                .await?;
        }

        let mut next_state = self
            .session_model_selections
            .get(sid)
            .map(|e| e.value().clone())
            .unwrap_or(SessionModelSelectionState {
                owner: None,
                model_id: clean_model.clone(),
                reasoning_preset: None,
                service_tier: None,
                routing_mode: None,
            });
        if owner.is_some() {
            next_state.owner = owner;
        }
        next_state.model_id = model_key.to_owned();
        if persist_reasoning_arg.is_some() {
            next_state.reasoning_preset = normalized_reasoning.clone();
        }
        if routing_mode.is_some() {
            next_state.routing_mode = routing_mode.clone();
        }
        self.session_model_selections
            .insert(sid.to_string(), next_state.clone());

        if let Some(sess) = self.sessions.get(sid).map(|e| Arc::clone(e.value())) {
            if let Some(resolved) = resolved_model {
                let mut guard = sess.lock().await;
                let provider = resolved.provider;
                let model_name = resolved.model_name.clone();
                guard.switch_model(provider, model_name);
                resolved.apply_to(guard.config_mut());
                guard.config_mut().reasoning_effort = next_state.reasoning_preset.clone();
            } else if persist_reasoning_arg.is_some() {
                let mut guard = sess.lock().await;
                guard.config_mut().reasoning_effort = normalized_reasoning;
            }
        }

        if let (Some(cleared_preset), Some(bus)) = (auto_cleared_preset, events) {
            self.emit_session_reasoning_preset_auto_cleared(
                bus,
                sid,
                &cleared_preset,
                &format!(
                    "Reasoning preset `{cleared_preset}` is not supported by model `{clean_model}`"
                ),
            );
        }

        Ok(json!({
            "success": true,
            "sessionId": sid,
            "modelId": clean_model,
            "modelPoolBinding": pool_binding,
            "reasoningModelId": next_state.reasoning_preset.as_ref().map(|_| &next_state.model_id),
            "reasoningPreset": next_state.reasoning_preset,
            "routingMode": next_state.routing_mode,
        }))
    }

    pub(crate) fn selected_mode_for_session(&self, session_id: &str) -> Option<String> {
        self.session_mode_selections
            .get(session_id)
            .map(|entry| entry.value().clone())
    }

    pub async fn update_session_mode(
        &self,
        session_id: &str,
        mode_id: &str,
    ) -> Result<Value, String> {
        self.update_session_mode_in_scope(
            crate::sessions::SessionScope::default(),
            session_id,
            mode_id,
        )
        .await
    }

    pub(crate) async fn update_session_mode_in_scope(
        &self,
        scope: crate::sessions::SessionScope,
        session_id: &str,
        mode_id: &str,
    ) -> Result<Value, String> {
        let sid = session_id.trim();
        if sid.is_empty() {
            return Err("sessionId is required".to_string());
        }
        let clean_mode = mode_id.trim();
        if clean_mode.is_empty() {
            return Err("modeId is required".to_string());
        }
        let preset_id = map_agent_type_to_preset(clean_mode);
        self.deny_if_collab_session(sid)?;
        if preset_id == flint_harness::COLLAB_READONLY_PRESET_ID {
            return Err(
                "cannot update mode into or out of a collab-isolated session".to_string(),
            );
        }
        self.session_mode_selections
            .insert(sid.to_string(), preset_id.clone());
        let _ = self
            .session_store
            .persist_session_mode_selection(scope, sid, &preset_id)
            .await;

        if self.has_session(sid) {
            let _ = self.switch_preset(sid, &preset_id).await?;
        }

        Ok(json!({
            "success": true,
            "sessionId": sid,
            "modeId": clean_mode,
            "presetId": preset_id,
        }))
    }

    // Both transports resolve against this manager's waiters, never the
    // legacy Core global or a UI event. Invalid decisions consume no waiter.
    pub(crate) fn answer_permission(&self, req: &Value, batch: bool) -> Result<Value, String> {
        let id = value_str(
            req,
            &[
                "requestId",
                "request_id",
                "callId",
                "call_id",
                "toolCallId",
                "tool_call_id",
            ],
        )
        .ok_or("Missing 'requestId' parameter")?;
        let reply = if let Some(value) = req.get("reply").or_else(|| req.get("decision")) {
            value.as_str().ok_or("Invalid permission reply")?
        } else {
            match value_bool(req, &["allow", "approved"]) {
                Some(true) if value_bool(req, &["always"]) == Some(true) => "always",
                Some(true) => "once",
                Some(false) => "reject",
                None => return Err("Missing 'reply' or 'allow' parameter".into()),
            }
        };
        let session = req
            .get("sessionId")
            .or_else(|| req.get("session_id"))
            .map(|v| {
                v.as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or("Invalid 'sessionId'")
            })
            .transpose()?;
        let feedback = value_str(req, &["feedback", "reason"]).map(str::to_owned);
        if batch {
            to_json_value(
                self.permission_broker
                    .resolve_batch_scoped(id, reply, feedback, session),
            )
        } else {
            let resolved = self
                .permission_broker
                .resolve_scoped(id, reply, feedback, session, None);
            Ok(json!({ "success": resolved, "resolved": resolved, "requestId": id }))
        }
    }

    pub fn interaction_snapshot(&self, session_id: &str) -> Value {
        let mut questions = self.user_input_broker.pending_questions(Some(session_id));
        let mut seen_tool_ids: HashSet<String> = questions
            .iter()
            .filter_map(|q| q.get("toolId").and_then(Value::as_str).map(ToString::to_string))
            .collect();

        let uim_snap = openbitfun_core::service::host_bridges::user_input_manager::get_user_input_manager()
            .pending_question_snapshot(session_id);
        for q in uim_snap.questions {
            if seen_tool_ids.insert(q.tool_id.clone()) {
                if let Ok(val) = serde_json::to_value(q) {
                    questions.push(val);
                }
            }
        }

        json!({
            "sessionId": session_id,
            "userQuestions": {
                "revision": self.user_input_broker.revision().saturating_add(uim_snap.revision),
                "questions": questions,
            },
            "permissions": self.permission_broker.permission_snapshot(session_id),
        })
    }

    pub(super) fn permission_mode_response(
        &self,
        session_id: &str,
        requested_turn_id: Option<&str>,
    ) -> SessionPermissionModeResponse {
        let active_turn_id = requested_turn_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .filter(|_| self.is_session_busy(session_id))
            .map(ToString::to_string)
            .or_else(|| self.active_turn_id(session_id));
        let turn_mode = active_turn_id
            .as_deref()
            .and_then(|tid| self.permission_broker.active_turn_mode(session_id, tid));
        SessionPermissionModeResponse {
            mode: self.permission_broker.session_mode(session_id),
            turn_mode,
            active_turn_id,
        }
    }
}

fn summarize(session_id: &str, session: &KernelSession) -> KernelSessionSummary {
    KernelSessionSummary {
        session_id: session_id.to_string(),
        preset_id: session.preset_id().to_string(),
        model: session.config().model.clone(),
        provider: session.config().provider.as_str().to_string(),
        active_leaf_id: session.tree().active_leaf_id().map(ToString::to_string),
        entry_count: session.tree().len(),
    }
}

pub(crate) fn infer_image_mime_from_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        _ => "image/png",
    }
}

/// Structured callers may send a user message envelope or content blocks.
/// Do not silently discard their text when there is also an attachment.
pub(crate) fn dialog_prompt(req: &Value) -> Result<(String, Vec<Value>), String> {
    let content = ["userInput", "user_input", "message", "text"]
        .iter()
        .find_map(|key| req.get(key))
        .unwrap_or(&Value::Null);
    let text = crate::sessions::readable_user_content(content);
    let mut images = extract_image_parts(req);
    if !content.is_string() && !content.is_null() {
        for block in crate::sessions::user_content_blocks(content) {
            if crate::sessions::user_block_text(block).is_some() {
                continue;
            }
            if matches!(
                block.get("type").and_then(Value::as_str),
                Some("input_image" | "image_url" | "image")
            ) {
                if let Some(url) = value_str(block, &["image_url", "dataUrl", "data_url"])
                    .or_else(|| block.get("image_url").and_then(|v| value_str(v, &["url"])))
                {
                    images.push(json!({ "type": "input_image", "image_url": url }));
                    continue;
                }
                if let (Some(mime), Some(data)) = (
                    block.pointer("/source/media_type").and_then(Value::as_str),
                    block.pointer("/source/data").and_then(Value::as_str),
                ) {
                    if mime.starts_with("image/") && !data.is_empty() {
                        images.push(flint_kernel::transcript::input_image_part_from_base64(
                            mime, data,
                        ));
                        continue;
                    }
                }
            }
            return Err("Unsupported userInput content block".into());
        }
    }
    if text.trim().is_empty() && images.is_empty() {
        return Err("userInput cannot be empty".into());
    }
    Ok((text, images))
}

pub(crate) fn extract_image_parts(req: &Value) -> Vec<Value> {
    let Some(list) = req
        .get("imageContexts")
        .or_else(|| req.get("image_contexts"))
        .or_else(|| req.get("images"))
        .or_else(|| req.get("attachments"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    list.iter()
        .filter_map(|item| {
            if item.get("type").and_then(Value::as_str).is_some()
                && item.get("image_url").is_some()
            {
                return Some(item.clone());
            }
            let meta = item.get("metadata").filter(|v| v.is_object());
            if let Some(url) = value_str(item, &["data_url", "dataUrl", "image_url", "imageUrl"])
                .or_else(|| {
                    meta.and_then(|m| {
                        value_str(m, &["data_url", "dataUrl", "image_url", "imageUrl"])
                    })
                })
            {
                return Some(json!({
                    "type": "input_image",
                    "image_url": url,
                }));
            }
            let image_path = value_str(item, &["image_path", "imagePath"]).or_else(|| {
                meta.and_then(|m| value_str(m, &["image_path", "imagePath"]))
            })?;
            let path = Path::new(image_path);
            let bytes = fs::read(path).ok()?;
            if let Some(part) = flint_kernel::transcript::input_image_part(&bytes) {
                return Some(part);
            }
            let mime = value_str(item, &["mime_type", "mimeType"])
                .or_else(|| meta.and_then(|m| value_str(m, &["mime_type", "mimeType"])))
                .unwrap_or_else(|| infer_image_mime_from_path(path));
            let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
            Some(flint_kernel::transcript::input_image_part_from_base64(
                mime, &b64,
            ))
        })
        .collect()
}

fn infer_mime_from_data_url(url: &str) -> Option<&str> {
    let rest = url.strip_prefix("data:")?;
    let mime = rest.split([';', ',']).next()?.trim();
    mime.starts_with("image/").then_some(mime)
}

fn extract_image_display_entries(req: Option<&Value>, image_parts: &[Value]) -> Vec<Value> {
    let from_req: Vec<Value> = req
        .and_then(|value| {
            value
                .get("imageContexts")
                .or_else(|| value.get("image_contexts"))
                .or_else(|| value.get("images"))
                .or_else(|| value.get("attachments"))
                .and_then(Value::as_array)
        })
        .map(|list| {
            list.iter()
                .enumerate()
                .filter_map(|(index, item)| {
                    let meta = item.get("metadata").filter(|v| v.is_object());
                    let nested_meta = meta
                        .and_then(|m| m.get("metadata"))
                        .filter(|v| v.is_object());

                    let mime_from_item = value_str(item, &["mime_type", "mimeType"])
                        .or_else(|| meta.and_then(|m| value_str(m, &["mime_type", "mimeType"])))
                        .or_else(|| {
                            nested_meta.and_then(|m| value_str(m, &["mime_type", "mimeType"]))
                        });

                    let raw_data_url =
                        value_str(item, &["data_url", "dataUrl", "image_url", "imageUrl"])
                            .or_else(|| item.get("image_url").and_then(|v| value_str(v, &["url"])))
                            .or_else(|| {
                                meta.and_then(|m| {
                                    value_str(m, &["data_url", "dataUrl", "image_url", "imageUrl"])
                                })
                            })
                            .map(ToOwned::to_owned)
                            .or_else(|| {
                                let b64 = value_str(item, &["base64Data", "base64_data", "data"])
                                    .or_else(|| {
                                        meta.and_then(|m| {
                                            value_str(m, &["base64Data", "base64_data", "data"])
                                        })
                                    })?;
                                if b64.starts_with("data:") {
                                    Some(b64.to_owned())
                                } else {
                                    let mime = mime_from_item.unwrap_or("image/png");
                                    Some(format!("data:{mime};base64,{b64}"))
                                }
                            });

                    let image_path = value_str(item, &["image_path", "imagePath"]).or_else(|| {
                        meta.and_then(|m| value_str(m, &["image_path", "imagePath"]))
                    });

                    if raw_data_url.is_none() && image_path.is_none() {
                        return None;
                    }

                    let id = value_str(item, &["id"])
                        .or_else(|| meta.and_then(|m| value_str(m, &["id"])))
                        .map(ToOwned::to_owned)
                        .unwrap_or_else(|| format!("image-{}", index + 1));

                    let name = value_str(item, &["name", "imageName", "image_name"])
                        .or_else(|| {
                            meta.and_then(|m| value_str(m, &["name", "imageName", "image_name"]))
                        })
                        .or_else(|| {
                            nested_meta
                                .and_then(|m| value_str(m, &["name", "imageName", "image_name"]))
                        })
                        .or_else(|| {
                            image_path
                                .and_then(|p| Path::new(p).file_name())
                                .and_then(|f| f.to_str())
                        })
                        .unwrap_or("image");

                    let mime_type = mime_from_item
                        .or_else(|| raw_data_url.as_deref().and_then(infer_mime_from_data_url))
                        .or_else(|| image_path.map(|p| infer_image_mime_from_path(Path::new(p))))
                        .unwrap_or("image/png");

                    let mut entry = json!({
                        "id": id,
                        "name": name,
                        "mime_type": mime_type,
                    });
                    if let Some(url) = raw_data_url {
                        entry["data_url"] = Value::String(url);
                    }
                    if let Some(path) = image_path {
                        entry["image_path"] = Value::String(path.to_owned());
                    }
                    Some(entry)
                })
                .collect()
        })
        .unwrap_or_default();

    if !from_req.is_empty() {
        return from_req;
    }

    image_parts
        .iter()
        .enumerate()
        .filter_map(|(index, part)| {
            let url = part["image_url"]
                .as_str()
                .or_else(|| part.pointer("/image_url/url")?.as_str())?
                .trim();
            if url.is_empty() {
                return None;
            }
            let mime_type = infer_mime_from_data_url(url).unwrap_or("image/png");
            Some(json!({
                "id": format!("image-{}", index + 1),
                "name": format!("image-{}.png", index + 1),
                "mime_type": mime_type,
                "data_url": url,
            }))
        })
        .collect()
}

/// Ensures `user_message_metadata["images"]` carries FlowChat display metadata whenever a
/// user turn includes images, preserving `id`, `name`, `mime_type`, `image_path`, and `data_url`.
pub(crate) fn attach_image_display_metadata(
    user_message_metadata: &mut Option<Value>,
    req: Option<&Value>,
    image_parts: &[Value],
) {
    if user_message_metadata
        .as_ref()
        .and_then(|m| m.get("images"))
        .and_then(Value::as_array)
        .is_some_and(|existing| !existing.is_empty())
    {
        return;
    }

    let display_entries = extract_image_display_entries(req, image_parts);
    if display_entries.is_empty() {
        return;
    }

    if !user_message_metadata.as_ref().is_some_and(Value::is_object) {
        *user_message_metadata = Some(json!({}));
    }
    if let Some(obj) = user_message_metadata.as_mut().and_then(Value::as_object_mut) {
        obj.insert("images".to_string(), Value::Array(display_entries));
    }
}



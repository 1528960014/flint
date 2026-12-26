use super::*;

// ============================================================================
// 3. DaemonPermissionBroker + DaemonPermissionPort (flint_kernel::PermissionPort)
// ============================================================================

/// Strict fail-closed policy verdict for automated `ExecShell` verification commands (P0-02).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VerifyExecAuthDecision {
    Allow,
    Ask(String),
    Deny(String),
}

/// Zero-Tauri per-session / per-turn permission policy mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DaemonPermissionMode {
    Ask,
    AutoApprove,
    FullAccess,
    ReadOnly,
}

impl DaemonPermissionMode {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "ask" | "always_ask" | "always-ask" => Some(Self::Ask),
            "auto_approve" | "auto-approve" | "smart" => Some(Self::AutoApprove),
            "full_access" | "full-access" | "auto" | "allow" | "auto_allow" | "auto-allow" => {
                Some(Self::FullAccess)
            }
            "read_only" | "read-only" | "readonly" => Some(Self::ReadOnly),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ask => "ask",
            Self::AutoApprove => "auto_approve",
            Self::FullAccess => "full_access",
            Self::ReadOnly => "read_only",
        }
    }
}

/// Persisted-in-memory grant allowing (or denying) a tool/resource within one session.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionPermissionGrant {
    pub id: String,
    pub session_id: String,
    pub tool_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource_pattern: Option<String>,
    pub allow: bool,
    pub granted_at_ms: u64,
}

impl SessionPermissionGrant {
    fn matches(&self, tool_name: &str, resources: &[String]) -> bool {
        let tool_ok = self.tool_name == "*" || self.tool_name.eq_ignore_ascii_case(tool_name);
        if !tool_ok {
            return false;
        }
        match self.resource_pattern.as_deref().map(str::trim) {
            None | Some("") | Some("*") => true,
            Some(pattern) => {
                if resources.is_empty() {
                    return true;
                }
                resources
                    .iter()
                    .all(|res| res == pattern || res.contains(pattern))
            }
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PendingPermissionMetadata {
    request_id: String,
    call_id: String,
    pub(super) session_id: String,
    round_id: String,
    order: u64,
    tool_call_id: String,
    project_id: String,
    agent_id: String,
    action: String,
    tool_name: String,
    description: String,
    resources: Vec<String>,
    intents: Vec<PermissionIntent>,
    created_at_ms: u64,
}

impl PendingPermissionMetadata {
    fn emit_requested_events(&self, publish: &dyn Fn(&str, Value)) {
        let flowchat_request = self.to_flowchat_value();
        let kernel_payload = json!({
            "sessionId": self.session_id,
            "callId": self.call_id,
            "requestId": self.request_id,
            "toolName": self.tool_name,
            "description": self.description,
            "intents": self.intents,
            "resources": self.resources,
        });

        publish("flint://kernel-permission-requested", kernel_payload.clone());
        publish("flint-kernel://permission-request", kernel_payload);
        publish(
            "agentic://tool-confirmation-required",
            json!({
                "sessionId": self.session_id,
                "requestId": self.request_id,
                "toolCallId": self.tool_call_id,
                "toolName": self.tool_name,
                "description": self.description,
                "resources": self.resources,
            }),
        );
        publish(
            "permission://event",
            json!({
                "event": "asked",
                "request": flowchat_request,
            }),
        );
    }

    fn to_flowchat_value(&self) -> Value {
        json!({
            "requestId": self.request_id,
            "callId": self.call_id,
            "roundId": self.round_id,
            "order": self.order,
            "toolCallId": self.tool_call_id,
            "projectId": self.project_id,
            "sessionId": self.session_id,
            "agentId": self.agent_id,
            "action": self.action,
            "toolName": self.tool_name,
            "description": self.description,
            "resources": self.resources,
            "saveResources": [],
            "source": {
                "kind": "tool_call",
                "identity": "flint_kernel",
            },
            "displayMetadata": {
                "description": self.description,
                "toolName": self.tool_name,
            },
            "createdAtMs": self.created_at_ms,
        })
    }
}

pub(super) struct PendingPermissionWaiter {
    tx: oneshot::Sender<ApprovalDecision>,
    publisher: RawEventPublisher,
    pub(super) metadata: PendingPermissionMetadata,
}

/// Shared interactive permission broker managing in-flight approval waiters, policy modes,
/// and per-session tool grants across all daemon `KernelSession`s.
#[derive(Clone, Default)]
pub struct DaemonPermissionBroker {
    pub(super) pending: Arc<DashMap<String, PendingPermissionWaiter>>,
    session_modes: Arc<DashMap<String, DaemonPermissionMode>>,
    active_turn_modes: Arc<DashMap<String, (String, DaemonPermissionMode)>>,
    session_grants: Arc<DashMap<String, Vec<SessionPermissionGrant>>>,
    // Mailbox mutations take the revision write lock; snapshots hold the
    // read side. A coalesced notification never carries a request payload.
    revision: tokio::sync::watch::Sender<u64>,
    order_seq: Arc<AtomicU64>,
}

impl DaemonPermissionBroker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn revision(&self) -> u64 {
        *self.revision.borrow()
    }

    fn bump_revision(&self) {
        self.revision.send_modify(|revision| *revision += 1);
    }

    pub(crate) fn subscribe_revisions(&self) -> tokio::sync::watch::Receiver<u64> {
        self.revision.subscribe()
    }

    pub(crate) fn pending_sessions_snapshot(&self) -> (u64, BTreeSet<String>) {
        let revision = self.revision.borrow();
        let sessions = self
            .pending
            .iter()
            .map(|e| e.metadata.session_id.clone())
            .collect();
        (*revision, sessions)
    }

    pub(super) fn permission_snapshot(&self, session_id: &str) -> Value {
        let (revision, pending) = {
            let revision = self.revision.borrow();
            (*revision, self.pending_metadata(Some(session_id)))
        };
        let requests: Vec<_> = pending
            .iter()
            .map(PendingPermissionMetadata::to_flowchat_value)
            .collect();
        json!({ "revision": revision, "requests": requests })
    }

    fn register_waiter(&self, id: &str, waiter: PendingPermissionWaiter) -> bool {
        self.revision.send_if_modified(|revision| {
            let dashmap::mapref::entry::Entry::Vacant(entry) = self.pending.entry(id.to_owned())
            else {
                return false;
            };
            entry.insert(waiter);
            *revision += 1;
            true
        })
    }

    fn take_waiter(
        &self,
        id: &str,
        session: Option<&str>,
        order: Option<u64>,
    ) -> Option<PendingPermissionWaiter> {
        let mut taken = None;
        self.revision.send_if_modified(|revision| {
            taken = self
                .pending
                .remove_if(id, |_, w| {
                    session.is_none_or(|sid| sid == w.metadata.session_id)
                        && order.is_none_or(|n| n == w.metadata.order)
                })
                .map(|(_, w)| w);
            if taken.is_some() {
                *revision += 1;
            }
            taken.is_some()
        });
        taken
    }

    pub fn set_session_mode(&self, session_id: &str, mode: Option<DaemonPermissionMode>) {
        match mode {
            Some(mode) => {
                self.session_modes.insert(session_id.to_string(), mode);
            }
            None => {
                self.session_modes.remove(session_id);
            }
        }
    }

    pub fn session_mode(&self, session_id: &str) -> Option<DaemonPermissionMode> {
        self.session_modes.get(session_id).map(|e| *e.value())
    }

    pub fn set_active_turn_mode(
        &self,
        session_id: &str,
        turn_id: &str,
        mode: Option<DaemonPermissionMode>,
    ) {
        match mode {
            Some(mode) => {
                self.active_turn_modes
                    .insert(session_id.to_string(), (turn_id.to_string(), mode));
            }
            None => {
                self.clear_active_turn_mode(session_id, Some(turn_id));
            }
        }
    }

    pub fn clear_active_turn_mode(&self, session_id: &str, expected_turn_id: Option<&str>) {
        match expected_turn_id {
            Some(turn_id) => {
                self.active_turn_modes.remove_if(session_id, |_, entry| entry.0 == turn_id);
            }
            None => {
                self.active_turn_modes.remove(session_id);
            }
        }
    }

    pub fn active_turn_mode(
        &self,
        session_id: &str,
        turn_id: &str,
    ) -> Option<DaemonPermissionMode> {
        self.active_turn_modes
            .get(session_id)
            .filter(|e| e.value().0 == turn_id)
            .map(|e| e.value().1)
    }

    pub fn effective_mode(
        &self,
        session_id: &str,
        fallback: BashPermissionPolicy,
    ) -> DaemonPermissionMode {
        if let Some(mode) = self
            .active_turn_modes
            .get(session_id)
            .map(|e| e.value().1)
            .or_else(|| self.session_modes.get(session_id).map(|e| *e.value()))
        {
            return mode;
        }
        match fallback {
            BashPermissionPolicy::AutoApprove => DaemonPermissionMode::FullAccess,
            BashPermissionPolicy::Smart => DaemonPermissionMode::AutoApprove,
            BashPermissionPolicy::AlwaysAsk => DaemonPermissionMode::Ask,
        }
    }

    pub fn grant_permission(
        &self,
        session_id: &str,
        tool_name: &str,
        resource_pattern: Option<String>,
        allow: bool,
    ) -> SessionPermissionGrant {
        let grant = SessionPermissionGrant {
            id: format!("grant_{}", uuid::Uuid::new_v4().simple()),
            session_id: session_id.to_string(),
            tool_name: tool_name.trim().to_string(),
            resource_pattern: resource_pattern
                .map(|p| p.trim().to_string())
                .filter(|p| !p.is_empty()),
            allow,
            granted_at_ms: now_unix_ms(),
        };
        self.session_grants
            .entry(session_id.to_string())
            .or_default()
            .push(grant.clone());
        self.bump_revision();
        grant
    }

    pub fn revoke_permission(
        &self,
        session_id: &str,
        grant_id: Option<&str>,
        tool_name: Option<&str>,
        resource_pattern: Option<&str>,
    ) -> usize {
        let Some(mut entry) = self.session_grants.get_mut(session_id) else {
            return 0;
        };
        let before = entry.len();
        if let Some(gid) = grant_id.map(str::trim).filter(|s| !s.is_empty()) {
            entry.retain(|g| g.id != gid);
        } else if let Some(tool) = tool_name.map(str::trim).filter(|s| !s.is_empty()) {
            let pat = resource_pattern.map(str::trim).filter(|s| !s.is_empty());
            entry.retain(|g| {
                let tool_match = g.tool_name.eq_ignore_ascii_case(tool);
                let pat_match = match pat {
                    Some(p) => g.resource_pattern.as_deref() == Some(p),
                    None => true,
                };
                !(tool_match && pat_match)
            });
        } else {
            entry.clear();
        }
        let removed = before.saturating_sub(entry.len());
        if removed > 0 {
            self.bump_revision();
        }
        removed
    }

    pub fn list_grants(&self, session_id: &str) -> Vec<SessionPermissionGrant> {
        self.session_grants
            .get(session_id)
            .map(|e| e.value().clone())
            .unwrap_or_default()
    }

    /// Evaluates `ExecShell { command, workdir }` strictly fail-closed for automated
    /// verification-gate execution (P0-02).
    ///
    /// Returns [`VerifyExecAuthDecision::Allow`] ONLY when:
    /// - `session_id` and `command` are non-empty,
    /// - the command is not classified as dangerous,
    /// - no matching deny grant exists on the session, AND
    /// - either an explicit matching allow grant exists OR the session's explicit
    ///   permission mode is `FullAccess`.
    ///
    /// `ReadOnly` blocks non-read-only commands with `Deny`; `Ask`, `AutoApprove`,
    /// or missing policy returns `Ask` (approval required, never silently allowed).
    pub fn evaluate_exec_shell_for_verify(
        &self,
        session_id: &str,
        command: &str,
        workdir: &str,
    ) -> VerifyExecAuthDecision {
        let sid = session_id.trim();
        if sid.is_empty() {
            return VerifyExecAuthDecision::Deny(
                "missing session_id for ExecShell policy check".to_string(),
            );
        }
        let trimmed_cmd = command.trim();
        if trimmed_cmd.is_empty() {
            return VerifyExecAuthDecision::Deny(
                "empty command for ExecShell policy check".to_string(),
            );
        }
        if let Some(reason) = flint_kernel::shell::classify_dangerous_command(trimmed_cmd) {
            return VerifyExecAuthDecision::Deny(format!(
                "high-risk command blocked by ExecShell policy: {reason}"
            ));
        }

        let explicit_mode = self
            .active_turn_modes
            .get(sid)
            .map(|e| e.value().1)
            .or_else(|| self.session_modes.get(sid).map(|e| *e.value()));

        if explicit_mode == Some(DaemonPermissionMode::ReadOnly) {
            if !matches!(
                flint_kernel::shell::classify_command_safety(trimmed_cmd),
                flint_kernel::shell::CommandSafety::SafeReadOnly
            ) {
                return VerifyExecAuthDecision::Deny(
                    "ExecShell blocked by read_only session permission mode".to_string(),
                );
            }
        }

        let trimmed_wd = workdir.trim();
        let mut has_explicit_allow = false;
        if let Some(grants) = self.session_grants.get(sid) {
            for grant in grants.value().iter().rev() {
                let tool_match = grant.tool_name == "*"
                    || grant.tool_name.eq_ignore_ascii_case("bash")
                    || grant.tool_name.eq_ignore_ascii_case("execshell")
                    || grant.tool_name.eq_ignore_ascii_case("verify_gate");
                if !tool_match {
                    continue;
                }
                let pat = grant.resource_pattern.as_deref().map(str::trim);
                if !grant.allow {
                    let deny_match = match pat {
                        None | Some("") | Some("*") => true,
                        Some(p) => trimmed_cmd.contains(p) || trimmed_wd.contains(p),
                    };
                    if deny_match {
                        return VerifyExecAuthDecision::Deny(format!(
                            "denied by session permission rule for `{}`",
                            grant.tool_name
                        ));
                    }
                } else {
                    let allow_match = match pat {
                        None | Some("") | Some("*") => true,
                        Some(p) => trimmed_cmd == p,
                    };
                    if allow_match {
                        has_explicit_allow = true;
                    }
                }
            }
        }

        if explicit_mode == Some(DaemonPermissionMode::FullAccess) || has_explicit_allow {
            return VerifyExecAuthDecision::Allow;
        }

        match explicit_mode {
            Some(DaemonPermissionMode::ReadOnly) => VerifyExecAuthDecision::Ask(
                "session is in read_only mode without explicit ExecShell allow grant".to_string(),
            ),
            Some(DaemonPermissionMode::Ask) => VerifyExecAuthDecision::Ask(
                "session permission mode is ask and no approved ExecShell grant exists"
                    .to_string(),
            ),
            Some(DaemonPermissionMode::AutoApprove) => VerifyExecAuthDecision::Ask(
                "session permission mode is auto_approve without explicit ExecShell allow grant"
                    .to_string(),
            ),
            None => VerifyExecAuthDecision::Ask(
                "no explicit ExecShell permission policy configured for session".to_string(),
            ),
            Some(DaemonPermissionMode::FullAccess) => unreachable!(),
        }
    }

    fn check_session_grant(
        &self,
        session_id: &str,
        tool_name: &str,
        resources: &[String],
    ) -> Option<ApprovalDecision> {
        let grants = self.session_grants.get(session_id)?;
        for grant in grants.value().iter().rev() {
            if grant.matches(tool_name, resources) {
                return Some(if grant.allow {
                    ApprovalDecision::Allow
                } else {
                    ApprovalDecision::Deny(format!(
                        "denied by session permission rule for `{tool_name}`"
                    ))
                });
            }
        }
        None
    }

    fn pending_metadata(&self, session_id: Option<&str>) -> Vec<PendingPermissionMetadata> {
        let filter_sid = session_id.map(str::trim).filter(|s| !s.is_empty());
        let mut items: Vec<PendingPermissionMetadata> = self
            .pending
            .iter()
            .filter(|entry| match filter_sid {
                Some(sid) => entry.value().metadata.session_id == sid,
                None => true,
            })
            .map(|entry| entry.value().metadata.clone())
            .collect();
        items.sort_by_key(|m| (m.order, m.created_at_ms));
        items
    }

    pub fn pending_requests(&self, session_id: Option<&str>) -> Vec<Value> {
        self.pending_metadata(session_id)
            .into_iter()
            .map(|m| m.to_flowchat_value())
            .collect()
    }

    pub fn replay_pending(&self, session_id: Option<&str>, events: &DaemonEventBus) -> usize {
        let items = self.pending_metadata(session_id);
        let count = items.len();
        let publish = |name: &str, payload: Value| {
            events.emit(name, payload);
        };
        for meta in items {
            meta.emit_requested_events(&publish);
        }
        count
    }

    pub fn resolve(&self, call_id: &str, allow: bool, reason: Option<String>) -> bool {
        let reply_kind = if allow { "once" } else { "reject" };
        self.resolve_with_reply(call_id, reply_kind, reason)
    }

    pub fn resolve_with_reply(
        &self,
        call_id: &str,
        reply_kind: &str,
        feedback: Option<String>,
    ) -> bool {
        self.resolve_scoped(call_id, reply_kind, feedback, None, None)
    }

    pub(super) fn resolve_scoped(
        &self,
        call_id: &str,
        reply_kind: &str,
        feedback: Option<String>,
        session: Option<&str>,
        order: Option<u64>,
    ) -> bool {
        let canonical_reply = match reply_kind.trim().to_ascii_lowercase().as_str() {
            "always" => "always",
            "once" | "allow" | "approve" | "true" => "once",
            "reject" | "deny" | "denied" | "false" => "reject",
            _ => return false,
        };
        let Some(waiter) = self.take_waiter(call_id, session, order) else {
            return false;
        };
        let decision = if canonical_reply == "reject" {
            ApprovalDecision::Deny(feedback.unwrap_or_else(|| "denied by user".to_string()))
        } else {
            ApprovalDecision::Allow
        };
        // An abandoned tool cannot acknowledge a decision or create a grant.
        if waiter.tx.send(decision).is_err() {
            return false;
        }
        if canonical_reply == "always" {
            self.grant_permission(
                &waiter.metadata.session_id,
                &waiter.metadata.tool_name,
                None,
                true,
            );
        }

        (waiter.publisher)(
            "permission://event",
            json!({
                "event": "replied",
                "requestId": call_id,
                "reply": { "reply": canonical_reply },
                "source": "flint_kernel",
            }),
        );
        true
    }

    pub fn resolve_batch(
        &self,
        call_id: &str,
        reply_kind: &str,
        feedback: Option<String>,
    ) -> Vec<String> {
        self.resolve_batch_scoped(call_id, reply_kind, feedback, None)
    }

    pub(super) fn resolve_batch_scoped(
        &self,
        call_id: &str,
        reply_kind: &str,
        feedback: Option<String>,
        session: Option<&str>,
    ) -> Vec<String> {
        let Some((sid, round_id, tool_name, order)) = self.pending.get(call_id).map(|e| {
            let meta = &e.metadata;
            (
                meta.session_id.clone(),
                meta.round_id.clone(),
                meta.tool_name.clone(),
                meta.order,
            )
        }) else {
            return Vec::new();
        };
        let mut resolved = Vec::new();
        if self.resolve_scoped(call_id, reply_kind, feedback.clone(), session, Some(order)) {
            resolved.push(call_id.to_string());
        } else {
            return resolved;
        }

        let norm_reply = reply_kind.trim().to_ascii_lowercase();
        let canonical_reply = match norm_reply.as_str() {
            "always" => "always",
            "reject" | "deny" | "denied" | "false" => "reject",
            _ => "once",
        };
        let is_always = canonical_reply == "always";

        let mut siblings: Vec<(u64, u64, String, String)> = self
            .pending
            .iter()
            .filter(|e| {
                let meta = &e.value().metadata;
                if meta.session_id != sid {
                    return false;
                }
                let same_round = !round_id.is_empty() && meta.round_id == round_id;
                let same_tool_always = is_always && meta.tool_name.eq_ignore_ascii_case(&tool_name);
                same_round || same_tool_always
            })
            .map(|e| {
                let meta = &e.value().metadata;
                (
                    meta.order,
                    meta.created_at_ms,
                    e.key().clone(),
                    meta.tool_name.clone(),
                )
            })
            .collect();
        siblings.sort_by_key(|(order, created, _, _)| (*order, *created));

        let mut granted_tools: HashSet<String> = HashSet::new();
        if is_always {
            granted_tools.insert(tool_name.to_ascii_lowercase());
        }

        for (order, _, sibling_id, sibling_tool) in siblings {
            let sibling_reply = if is_always {
                if granted_tools.insert(sibling_tool.to_ascii_lowercase()) {
                    "always"
                } else {
                    "once"
                }
            } else {
                canonical_reply
            };
            if self.resolve_scoped(
                &sibling_id,
                sibling_reply,
                feedback.clone(),
                Some(&sid),
                Some(order),
            ) {
                resolved.push(sibling_id);
            }
        }
        resolved
    }

    pub fn cancel_session_pending(&self, session_id: &str, reason: &str) -> usize {
        let ids: Vec<String> = self
            .pending
            .iter()
            .filter(|e| e.value().metadata.session_id == session_id)
            .map(|e| e.key().clone())
            .collect();
        let mut count = 0;
        for id in ids {
            if let Some(waiter) = self.take_waiter(&id, Some(session_id), None) {
                (waiter.publisher)(
                    "permission://event",
                    json!({
                        "event": "cancelled",
                        "requestId": id,
                        "reason": reason,
                    }),
                );
                let _ = waiter.tx.send(ApprovalDecision::Deny(reason.to_string()));
                count += 1;
            }
        }
        count
    }
}

/// `flint_kernel::PermissionPort` implementation backed by [`DaemonPermissionBroker`].
pub struct DaemonPermissionPort {
    session_id: String,
    broker: DaemonPermissionBroker,
    publisher: RawEventPublisher,
    event_bridge: Option<Arc<DaemonEventBridge>>,
    project_id: Option<String>,
}

impl DaemonPermissionPort {
    pub fn new(
        session_id: impl Into<String>,
        broker: DaemonPermissionBroker,
        publisher: RawEventPublisher,
    ) -> Self {
        Self {
            session_id: session_id.into(),
            broker,
            publisher,
            event_bridge: None,
            project_id: None,
        }
    }

    pub fn with_event_bridge(mut self, bridge: Arc<DaemonEventBridge>) -> Self {
        self.event_bridge = Some(bridge);
        self
    }

    pub fn with_project_id(mut self, project_id: impl Into<String>) -> Self {
        let trimmed = project_id.into().trim().to_string();
        self.project_id = (!trimmed.is_empty()).then_some(trimmed);
        self
    }

    fn is_read_only_intents(intents: &[PermissionIntent]) -> bool {
        intents.iter().all(|intent| match intent {
            PermissionIntent::ReadPath { .. } => true,
            PermissionIntent::ExecShell { command, .. } => {
                matches!(classify_command_safety(command), CommandSafety::SafeReadOnly)
            }
            _ => false,
        })
    }

    fn high_risk_shell_reason(intents: &[PermissionIntent]) -> Option<&'static str> {
        intents.iter().find_map(|intent| match intent {
            PermissionIntent::ExecShell { command, .. } => {
                flint_kernel::shell::classify_dangerous_command(command)
            }
            _ => None,
        })
    }

    fn extract_resources(intents: &[PermissionIntent]) -> Vec<String> {
        intents
            .iter()
            .map(|intent| match intent {
                PermissionIntent::ReadPath { path }
                | PermissionIntent::WritePath { path }
                | PermissionIntent::DeletePath { path } => path.clone(),
                PermissionIntent::ExecShell { command, .. } => command.clone(),
                PermissionIntent::Network { target } => target.clone(),
                PermissionIntent::Subagent { preset_id } => format!("subagent:{preset_id}"),
                PermissionIntent::Custom { action, detail } => format!("{action}: {detail}"),
            })
            .collect()
    }
}

#[async_trait]
impl PermissionPort for DaemonPermissionPort {
    async fn authorize(&self, req: PermissionRequest) -> ApprovalDecision {
        let resources = Self::extract_resources(&req.intents);

        let effective_mode = self.broker.effective_mode(&self.session_id, req.policy);
        match effective_mode {
            DaemonPermissionMode::FullAccess => return ApprovalDecision::Allow,
            DaemonPermissionMode::ReadOnly => {
                if Self::is_read_only_intents(&req.intents) {
                    return ApprovalDecision::Allow;
                }
                return ApprovalDecision::Deny(format!(
                    "tool `{}` blocked by read-only permission mode",
                    req.tool_name
                ));
            }
            DaemonPermissionMode::AutoApprove if Self::is_read_only_intents(&req.intents) => {
                return ApprovalDecision::Allow;
            }
            _ => {}
        }

        let high_risk_reason = Self::high_risk_shell_reason(&req.intents);

        if high_risk_reason.is_none() {
            if let Some(grant_decision) =
                self.broker
                    .check_session_grant(&self.session_id, &req.tool_name, &resources)
            {
                return grant_decision;
            }
        }

        let effective_description = match high_risk_reason {
            Some(reason) => format!("[HIGH RISK: {reason}] {}", req.description),
            None => req.description.clone(),
        };

        let (tx, rx) = oneshot::channel();
        let order = self.broker.order_seq.fetch_add(1, Ordering::Relaxed);
        let round_id = self
            .event_bridge
            .as_ref()
            .and_then(|bridge| bridge.active_round_id())
            .unwrap_or_default();
        let project_id = self
            .project_id
            .clone()
            .or_else(|| {
                self.event_bridge
                    .as_ref()
                    .and_then(|bridge| bridge.active_workspace_id())
            })
            .unwrap_or_default();
        let metadata = PendingPermissionMetadata {
            request_id: req.call_id.clone(),
            call_id: req.call_id.clone(),
            session_id: self.session_id.clone(),
            round_id,
            order,
            tool_call_id: req.call_id.clone(),
            project_id,
            agent_id: "flint-kernel".to_string(),
            action: req.tool_name.clone(),
            tool_name: req.tool_name.clone(),
            description: effective_description,
            resources: resources.clone(),
            intents: req.intents.clone(),
            created_at_ms: now_unix_ms(),
        };
        let registered = self.broker.register_waiter(
            &req.call_id,
            PendingPermissionWaiter {
                tx,
                publisher: Arc::clone(&self.publisher),
                metadata: metadata.clone(),
            },
        );
        if !registered {
            return ApprovalDecision::Deny("permission request ID is already pending".into());
        }
        // Cancellation may drop this future instead of closing its oneshot.
        // An old guard must not retire a later waiter that reused the ID.
        struct Registration<'a>(&'a DaemonPermissionBroker, &'a str, u64);
        impl Drop for Registration<'_> {
            fn drop(&mut self) {
                if let Some(waiter) = self.0.take_waiter(self.1, None, Some(self.2)) {
                    (waiter.publisher)(
                        "permission://event",
                        json!({
                            "event": "cancelled", "requestId": self.1, "reason": "Permission request ended",
                        }),
                    );
                }
            }
        }
        let _registration = Registration(&self.broker, &req.call_id, order);

        // Emit kernel permission events + FlowChat confirmation & canonical permission events.
        let publish = |name: &str, payload: Value| {
            (self.publisher)(name, payload);
        };
        metadata.emit_requested_events(&publish);

        match rx.await {
            Ok(decision) => decision,
            Err(_) => ApprovalDecision::Deny("permission request channel closed".into()),
        }
    }
}

// ============================================================================
// 4. DaemonUserInputBroker + DaemonUserInputPort (flint_kernel::UserInputPort)
// ============================================================================

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PendingUserQuestionEntry {
    tool_id: String,
    pub(super) session_id: String,
    questions: Vec<UserQuestionItem>,
    registered_at_ms: u64,
}

pub(super) struct PendingUserQuestionWaiter {
    tx: oneshot::Sender<Result<UserQuestionResponse, String>>,
    pub(super) entry: PendingUserQuestionEntry,
}

/// Interactive broker for `flint_kernel::UserInputPort` (`AskUserQuestionTool`).
#[derive(Clone, Default)]
pub struct DaemonUserInputBroker {
    pub(super) pending: Arc<DashMap<String, PendingUserQuestionWaiter>>,
    revision: Arc<AtomicU64>,
}

impl DaemonUserInputBroker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn revision(&self) -> u64 {
        self.revision.load(Ordering::Relaxed)
    }

    fn bump_revision(&self) -> u64 {
        self.revision.fetch_add(1, Ordering::Relaxed) + 1
    }

    pub fn pending_questions(&self, session_id: Option<&str>) -> Vec<Value> {
        let filter_sid = session_id.map(str::trim).filter(|s| !s.is_empty());
        let mut list: Vec<PendingUserQuestionEntry> = self
            .pending
            .iter()
            .filter(|e| match filter_sid {
                Some(sid) => e.value().entry.session_id == sid,
                None => true,
            })
            .map(|e| e.value().entry.clone())
            .collect();
        list.sort_by_key(|q| q.registered_at_ms);
        list.into_iter()
            .filter_map(|q| serde_json::to_value(q).ok())
            .collect()
    }

    pub fn submit_answer(
        &self,
        tool_id: &str,
        answers: HashMap<String, Value>,
        cancelled: bool,
    ) -> bool {
        let Some((_, waiter)) = self.pending.remove(tool_id) else {
            return false;
        };
        self.bump_revision();
        waiter
            .tx
            .send(Ok(UserQuestionResponse { answers, cancelled }))
            .is_ok()
    }

    pub fn cancel_session_pending(&self, session_id: &str) -> usize {
        let ids: Vec<String> = self
            .pending
            .iter()
            .filter(|e| e.value().entry.session_id == session_id)
            .map(|e| e.key().clone())
            .collect();
        let mut count = 0;
        for id in ids {
            if let Some((_, waiter)) = self.pending.remove(&id) {
                self.bump_revision();
                let _ = waiter.tx.send(Ok(UserQuestionResponse {
                    answers: HashMap::new(),
                    cancelled: true,
                }));
                count += 1;
            }
        }
        count
    }
}

/// `flint_kernel::UserInputPort` implementation backed by [`DaemonUserInputBroker`].
pub struct DaemonUserInputPort {
    session_id: String,
    broker: DaemonUserInputBroker,
    publisher: RawEventPublisher,
}

impl DaemonUserInputPort {
    pub fn new(
        session_id: impl Into<String>,
        broker: DaemonUserInputBroker,
        publisher: RawEventPublisher,
    ) -> Self {
        Self {
            session_id: session_id.into(),
            broker,
            publisher,
        }
    }
}

#[async_trait]
impl UserInputPort for DaemonUserInputPort {
    async fn ask_user(&self, req: UserQuestionRequest) -> Result<UserQuestionResponse, String> {
        let (tx, rx) = oneshot::channel();
        let entry = PendingUserQuestionEntry {
            tool_id: req.call_id.clone(),
            session_id: self.session_id.clone(),
            questions: req.questions.clone(),
            registered_at_ms: now_unix_ms(),
        };
        self.broker
            .pending
            .insert(req.call_id.clone(), PendingUserQuestionWaiter { tx, entry });
        self.broker.bump_revision();

        let payload = json!({
            "sessionId": self.session_id,
            "session_id": self.session_id,
            "toolId": req.call_id,
            "tool_id": req.call_id,
            "callId": req.call_id,
            "questions": req.questions,
        });
        (self.publisher)("agentic://user-question-required", payload.clone());
        (self.publisher)("backend-event-toolawaitinguserinput", payload.clone());
        (self.publisher)("flint://kernel-user-question", payload);

        match rx.await {
            Ok(result) => result,
            Err(_) => {
                self.broker.pending.remove(&req.call_id);
                self.broker.bump_revision();
                Err("user question channel closed".to_string())
            }
        }
    }
}


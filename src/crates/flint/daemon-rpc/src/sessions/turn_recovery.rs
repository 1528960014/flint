//! Lazy maintenance of abandoned FlowChat snapshots. Never cancel a runtime,
//! advance its clock, replay a tool, or synthesize a successful tool result.
use super::*;
use flint_kernel::engine::TurnReceipt;
use openbitfun_core::service::session::SessionWriteLock;

/// A second daemon can view the same projects directory but cannot inspect our
/// in-memory producer table. Tag only unfinished snapshots with an opaque
/// instance ID backed by an OS lease. A crash releases it without a timeout.
pub(super) struct WriterInstance {
    id: String,
    leases: StdMutex<HashMap<PathBuf, SessionWriteLock>>,
}

impl Default for WriterInstance {
    fn default() -> Self {
        Self {
            id: format!("writer-{}", uuid::Uuid::new_v4().simple()),
            leases: StdMutex::new(HashMap::new()),
        }
    }
}

pub(super) struct HistoryRepair {
    writer: Arc<WriterInstance>,
    writer_scope: PathBuf,
    kernel_sessions_root: Option<PathBuf>,
    kernel: Option<Weak<crate::kernel::DaemonKernelManager>>,
    acp: Option<Arc<crate::acp_bridge::DaemonAcpBridge>>,
    started_at: SystemTime,
    // None on the save path: that caller already owns the lock and refreshes metadata.
    read_lock: Option<Arc<Mutex<()>>>,
    count_path: PathBuf,
}

impl SessionStore {
    /// A headless producer may start its next turn before a renderer saves it.
    /// Check only the previous durable head here; full history loads/saves
    /// already inspect the other visible turns without a second scan.
    pub(crate) async fn repair_before_turn(
        &self,
        scope: SessionScope,
        sid: String,
        tid: String,
        index: usize,
    ) -> Result<(), String> {
        validate_session_id(&sid)?;
        let scope = self.enrich_scope(scope).await;
        let Some(resolved) = self.locate_session_dir_async(&scope, &sid).await? else {
            return Ok(());
        };
        let repair = self.history_repair(&resolved.dir, true);
        tokio::task::spawn_blocking(move || {
            let bucket = &resolved.dir;
            let Some(head) = read_session_metadata(bucket, &sid)?.and_then(|m| m.last_turn) else {
                return Ok(());
            };
            if head.status != TurnStatus::InProgress
                || head.turn_id == tid
                || head.turn_index >= index
            {
                return Ok(());
            }
            let Some(row) = history_snapshot(bucket, &sid, &head.turn_id, head.turn_index) else {
                return Ok(());
            };
            repair.reconcile(bucket, &sid, &mut [row], index, &mut ViewScan::new(false))
        })
        .await
        .map_err(|e| format!("Session history repair task failed: {e}"))?
    }

    pub(super) fn history_repair(&self, bucket: &Path, on_read: bool) -> HistoryRepair {
        let storage_family = self
            .projects_root()
            .filter(|p| bucket.starts_with(p))
            .unwrap_or(&self.root_dir);
        HistoryRepair {
            writer: self.history_writer.clone(),
            kernel_sessions_root: self.kernel_sessions_root.get().cloned(),
            writer_scope: storage_family.join("turn-writers"),
            kernel: self.history_kernel.get().cloned(),
            acp: self.get_acp_bridge(),
            started_at: self.started_at,
            read_lock: on_read.then(|| self.io_lock.clone()),
            count_path: self.navigation_count_path(bucket),
        }
    }
}

/// Find the persisted identity, not just the filename today's writer would
/// choose. An old underscore or unpadded filename must not be resurrected
/// as a new canonical file by a delayed checkpoint.
pub(super) fn history_snapshot(
    bucket: &Path,
    sid: &str,
    tid: &str,
    index: usize,
) -> Option<ViewTurn> {
    let read = |path: PathBuf| {
        let stored = read_stored_turn(&path).ok()?;
        let turn = stored.turn;
        if turn.session_id != sid || turn.turn_id != tid || turn.turn_index != index {
            return None;
        }
        let mut row = ViewTurn::new(Some(path), turn);
        row.writer = stored.persistence_writer;
        Some(row)
    };
    let canonical = session_turn_path(bucket, sid, index);
    read(canonical.clone()).or_else(|| {
        fs::read_dir(session_turns_dir(bucket, sid))
            .ok()?
            .flatten()
            .map(|entry| entry.path())
            .filter(|p| p != &canonical && turn_file_index(p) == Some(index))
            .find_map(read)
    })
}

impl HistoryRepair {
    pub(super) fn writer_id(&self) -> Result<&str, String> {
        let mut leases = self.writer.leases.lock().unwrap_or_else(|e| e.into_inner());
        if !leases.contains_key(&self.writer_scope) {
            let lock = SessionWriteLock::try_acquire(&self.writer_scope, &self.writer.id)
                .map_err(|e| format!("Cannot acquire turn writer lease: {e}"))?;
            leases.insert(self.writer_scope.clone(), lock);
        }
        Ok(&self.writer.id)
    }

    fn foreign_writer(&self, doc: &Value) -> bool {
        doc.get("persistenceWriter").is_some_and(|v| {
            v.as_str().is_none_or(|id| {
                id != self.writer.id
                    && !fs::metadata(&self.writer_scope)
                        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
                    && SessionWriteLock::is_in_use(&self.writer_scope, id).unwrap_or(true)
            })
        })
    }

    fn while_inactive<T>(&self, sid: &str, tid: &str, action: impl FnOnce() -> T) -> Option<T> {
        let check_acp = || match &self.acp {
            Some(acp) => acp.while_history_turn_inactive(sid, tid, action),
            None => Some(action()),
        };
        match &self.kernel {
            Some(owner) => owner
                .upgrade()?
                .while_history_turn_inactive(sid, tid, check_acp)
                .flatten(),
            None => check_acp(),
        }
    }

    pub(super) fn protected(&self, sid: &str, tid: &str) -> bool {
        self.while_inactive(sid, tid, || ()).is_none()
    }

    fn eligible(&self, t: &ViewTurn, sid: &str, last: usize) -> bool {
        if t.status != TurnStatus::InProgress
            || t.session_id != sid
            || t.turn_id.is_empty()
            || t.extra.get("recovery").is_some_and(|r| !r.is_null())
        {
            return false;
        }
        if t.turn_index < last {
            return true;
        }
        // Do not consume an optimistic save before admission, or preempt ACP's
        // tail checkpoint replay. A last turn needs positive evidence it is old.
        self.read_lock.is_some()
            && !t
                .agent_type
                .as_deref()
                .is_some_and(|s| s.starts_with("acp:"))
            && !t
                .user_message
                .metadata
                .as_ref()
                .is_some_and(|m| m["acpRuntimeOwnsHistory"] == true)
            && match t.writer.as_deref() {
                Some(id) => id != self.writer.id,
                None => t
                    .path
                    .as_ref()
                    .and_then(|p| fs::metadata(p).ok()?.modified().ok())
                    .is_some_and(|m| m <= self.started_at),
            }
    }

    pub(super) fn reconcile(
        &self,
        bucket: &Path,
        sid: &str,
        turns: &mut [ViewTurn],
        last: usize,
        scan: &mut ViewScan,
    ) -> Result<(), String> {
        if !turns.iter().any(|t| self.eligible(t, sid, last)) {
            // A process can exit after the turn rename but before updating
            // its catalog head. Retry just that interrupted head on the next read.
            if self.read_lock.is_none()
                || !turns.iter().any(|t| is_repaired(t))
                || !read_session_metadata(bucket, sid)?
                    .as_ref()
                    .is_some_and(|m| turns.iter().any(|t| is_repaired(t) && stale_head(m, t)))
            {
                return Ok(());
            }
        }
        // The next observer must retry if a real owner or a concurrent write
        // prevents repair. Never pin an orphan in a warm indexed window.
        scan.cacheable = false;
        let _io = self.read_lock.as_ref().map(|l| l.blocking_lock());
        // Respect other session owners (including Tauri/ACP, rewind and recovery).
        let _exclusive = if self.read_lock.is_some() {
            match SessionWriteLock::try_acquire_for_maintenance(bucket, sid) {
                Ok(g) => Some(g),
                Err(openbitfun_core::service::session::SessionWriteLockError::InUse) => {
                    return Ok(())
                }
                Err(e) => {
                    log::warn!("Cannot acquire session history repair lock for {sid}: {e}");
                    return Ok(());
                }
            }
        } else {
            None
        }; // save_session_turn already holds the session writer

        let mut boundary_scan = ViewScan::new(false);
        let boundary = read_staged_revert_boundary(bucket, sid, &mut boundary_scan);
        if !boundary_scan.cacheable
            || (boundary.is_none()
                && !fs::symlink_metadata(bucket.join(sid).join("session-revert.json"))
                    .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound))
        {
            // A transitional, future or unreadable rewind is not permission
            // to change history. Ordinary history reads remain best-effort.
            return Ok(());
        }
        // Older ACP records can omit agentType on the turn itself. The ACP
        // recovery owner must replay its journal before settling that head.
        let mut meta = read_session_metadata(bucket, sid)?;
        let acp_session = crate::chat_ai::is_acp_session_id_prefix(sid)
            || meta
                .as_ref()
                .is_some_and(|m| crate::chat_ai::is_acp_session_metadata(sid, m));
        let pending_acp = meta
            .as_ref()
            .and_then(|m| m.custom_metadata.as_ref())
            .and_then(|m| m.get("acpPendingTurn"))
            .filter(|turn| !turn.is_null())
            .map(|turn| {
                turn.get("turnId")
                    .or_else(|| turn.get("turn_id"))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned()
            });
        let recovery_head = meta.as_ref().and_then(|m| {
            m.last_turn
                .as_ref()
                .filter(|head| head.recovery_pending == Some(true) || acp_session)
                .cloned()
        });
        let kernel_dir = self.kernel_sessions_root.as_ref().filter(|_| !acp_session).map(|r| r.join(sid));
        for row in turns.iter_mut() {
            // Legacy ACP metadata may lack lastTurn, and a pending prompt can
            // be assigned a different index during replay. Protect its ID.
            if (acp_session && row.turn_index == last)
                || pending_acp
                    .as_deref()
                    .is_some_and(|id| id.is_empty() || id == row.turn_id)
                || recovery_head
                    .as_ref()
                    .is_some_and(|h| h.turn_id == row.turn_id && h.turn_index == row.turn_index)
                || !(self.eligible(row, sid, last)
                    || (is_repaired(row) && meta.as_ref().is_some_and(|m| stale_head(m, row))))
                || boundary.is_some_and(|b| row.turn_index >= b)
                || self.protected(sid, &row.turn_id)
            {
                continue;
            }
            let Some(path) = row.path.as_ref() else {
                continue;
            };
            if !fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_file()) {
                continue;
            }
            // Re-read *after* acquiring ownership: a final save may have won
            // the race. Edit the original envelope/filename, not a typed
            // reserialization that could change legacy attachment blocks.
            let raw = fs::read(path).map_err(|e| format!("Cannot read history for repair: {e}"))?;
            let mut doc: Value = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
            let field = |a: &str, b: &str| doc.get(a).or_else(|| doc.get(b));
            if self.foreign_writer(&doc)
                || field("sessionId", "session_id").and_then(Value::as_str) != Some(sid)
                || field("turnId", "turn_id").and_then(Value::as_str) != Some(row.turn_id.as_str())
                || field("turnIndex", "turn_index").and_then(Value::as_u64)
                    != Some(row.turn_index as u64)
                || doc.get("recovery").is_some_and(|v| !v.is_null())
                || field("schemaVersion", "schema_version")
                    .and_then(Value::as_u64)
                    .is_some_and(|v| v > u64::from(SESSION_STORAGE_SCHEMA_VERSION))
            {
                continue;
            }
            // The initial scan can predate a new optimistic checkpoint. In
            // particular a stale foreign head may now have a local writer,
            // or a producer may have attached recovery data since the scan.
            let current: StoredDialogTurnFile =
                serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
            row.writer = current.persistence_writer;
            row.body = current.turn;
            if row.status == TurnStatus::InProgress {
                if !self.eligible(row, sid, last) {
                    continue;
                }
                let receipt = match kernel_dir.as_ref().filter(|_| row.kind == DialogTurnKind::UserDialog) {
                    Some(dir) => match fs::read(TurnReceipt::path(dir, &row.turn_id)) {
                        Ok(bytes) => serde_json::from_slice::<TurnReceipt>(&bytes).ok().filter(|r| {
                            r.session_id == sid && r.turn_id == row.turn_id
                        }),
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                        Err(e) => {
                            // A temporary read failure is not evidence of a crash.
                            log::warn!("Cannot read turn receipt for {sid}: {e}");
                            continue;
                        }
                    },
                    None => None,
                };
                settle_turn(&mut doc, receipt.as_ref());
                let bytes = serde_json::to_vec(&doc).map_err(|e| e.to_string())?;
                let prepared = crate::config::prepare_json_bytes(path, &bytes)?;
                let Some(committed) = self.while_inactive(sid, &row.turn_id, || prepared.commit())
                else {
                    continue;
                };
                committed?;
            }
            if row.status == TurnStatus::InProgress {
                let fresh: StoredDialogTurnFile =
                    serde_json::from_value(doc).map_err(|e| e.to_string())?;
                row.body = fresh.turn;
            }
            if self.read_lock.is_some() && (row.status == TurnStatus::Cancelled || is_repaired(row)) {
                if let Some(meta) = &mut meta {
                    if mark_last_repaired(meta, row) {
                        if settle_metadata_head(bucket, sid, row)? {
                            rebuild_and_write_index(bucket, &self.count_path, now_unix_ms())?;
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

// The typed lastTurn does not contain every field older or newer hosts may
// have written. Publish status and terminal time together, as for the turn itself.
fn settle_metadata_head(bucket: &Path, sid: &str, row: &DialogTurnData) -> Result<bool, String> {
    let path = session_metadata_path(bucket, sid);
    let raw = fs::read(&path).map_err(|e| e.to_string())?;
    let mut doc: Value = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
    if doc
        .get("sessionId")
        .or_else(|| doc.get("session_id"))
        .and_then(Value::as_str)
        != Some(sid)
        || doc
            .get("schemaVersion")
            .or_else(|| doc.get("schema_version"))
            .and_then(Value::as_u64)
            .is_some_and(|v| v > u64::from(SESSION_STORAGE_SCHEMA_VERSION))
    {
        return Ok(false);
    }
    let key = if doc.get("lastTurn").is_some() {
        "lastTurn"
    } else {
        "last_turn"
    };
    let Some(head) = doc.get_mut(key) else {
        return Ok(false);
    };
    let status = serde_json::to_value(row.status).map_err(|e| e.to_string())?;
    let pending = matches!(
        head["status"].as_str(),
        Some("inprogress" | "inProgress" | "in_progress")
    );
    if (!pending && head["status"] != status) || head
        .get("turnId")
        .or_else(|| head.get("turn_id"))
        .and_then(Value::as_str)
        != Some(row.turn_id.as_str())
        || head
            .get("turnIndex")
            .or_else(|| head.get("turn_index"))
            .and_then(Value::as_u64)
            != Some(row.turn_index as u64)
    {
        return Ok(false);
    }
    head["status"] = status;
    if let Some(end) = row.end_time.filter(|end| *end > 0) {
        set_end_time(head, end);
    }
    if let Some(end) = finished_user_turn_end_time(row).filter(|end| *end > 0) {
        let previous = doc.get("lastFinishedAt").or_else(|| doc.get("last_finished_at"))
            .and_then(Value::as_u64).unwrap_or_default();
        doc.as_object_mut().unwrap().remove("last_finished_at");
        doc["lastFinishedAt"] = previous.max(end).into();
    }
    atomic_write_json(&path, &doc)?;
    if let Ok(mut cache) = SESSION_METADATA_CACHE.lock() {
        cache.remove(&path);
    }
    invalidate_bucket_cache(bucket);
    Ok(true)
}

pub(super) fn is_repaired(t: &ViewTurn) -> bool {
    matches!(
        (t.status, t.finish_reason.as_deref()),
        (TurnStatus::Cancelled, Some("interrupted" | "cancelled"))
            | (TurnStatus::Error, Some("error"))
            | (TurnStatus::Completed, Some("complete" | "max_rounds" | "stopped_max_cost"))
    )
}

fn stale_head(meta: &SessionMetadata, row: &DialogTurnData) -> bool {
    meta.session_id == row.session_id
        && meta.last_turn.as_ref().is_some_and(|last| {
            (last.status == TurnStatus::InProgress
                || (last.status == row.status && last.end_time.unwrap_or_default() == 0
                    && row.end_time.unwrap_or_default() > 0))
                && last.recovery_pending != Some(true)
                && last.turn_id == row.turn_id
                && last.turn_index == row.turn_index
        })
}

pub(super) fn mark_last_repaired(meta: &mut SessionMetadata, row: &DialogTurnData) -> bool {
    if !stale_head(meta, row) {
        return false;
    }
    if let Some(last) = &mut meta.last_turn {
        last.status = row.status;
        if let Some(end) = row.end_time.filter(|end| *end > 0) {
            last.end_time = Some(end);
        }
    }
    if let Some(end) = finished_user_turn_end_time(row).filter(|end| *end > 0) {
        meta.last_finished_at = Some(meta.last_finished_at.unwrap_or_default().max(end));
    }
    true
}

fn items<'a>(v: &'a mut Value, camel: &str, snake: &str) -> &'a mut [Value] {
    let key = if v.get(camel).is_some() { camel } else { snake };
    v.get_mut(key)
        .and_then(Value::as_array_mut)
        .map(Vec::as_mut_slice)
        .unwrap_or_default()
}

fn cancel_unfinished(v: &mut Value) {
    if matches!(
        v["status"].as_str(),
        Some(
            "running"
                | "pending"
                | "streaming"
                | "preparing"
                | "inprogress"
                | "inProgress"
                | "in_progress"
                | "queued"
                | "starting"
                | "receiving"
                | "waiting"
                | "confirming"
                | "confirmed"
                | "analyzing"
                | "pending_confirmation"
        )
    ) {
        v["status"] = "cancelled".into();
    }
}

fn set_end_time(doc: &mut Value, end: u64) {
    if let Some(obj) = doc.as_object_mut() {
        obj.remove("end_time");
        obj.insert("endTime".into(), end.into());
    }
}

// Mirror the kernel event bridge. Session summaries, model usage and streamed
// text are never terminal evidence, even in combination.
fn settle_turn(doc: &mut Value, receipt: Option<&TurnReceipt>) {
    let (status, reason) = match receipt.map(|r| r.status.as_str()) {
        Some("completed") => ("completed", "complete"),
        Some("stopped_max_turns") => ("completed", "max_rounds"),
        Some("stopped_max_cost") => ("completed", "stopped_max_cost"),
        Some("cancelled") => ("cancelled", "cancelled"),
        Some("error" | "aborted" | "context_full") => ("error", "error"),
        _ => ("cancelled", "interrupted"),
    };
    doc["status"] = status.into();
    if let Some(obj) = doc.as_object_mut() {
        obj.remove("persistenceWriter");
        obj.remove("finish_reason");
        obj.remove("has_final_response");
    }
    // Recovery time is not execution time. Legacy and unrecognized receipts
    // cannot supply a timestamp; retain any existing checkpoint time instead.
    if let Some(r) = receipt.filter(|r| reason != "interrupted" && r.ended_at_ms > 0) {
        set_end_time(doc, r.ended_at_ms);
    }
    doc["finishReason"] = reason.into();
    doc["hasFinalResponse"] =
        (status == "completed" && receipt.is_some_and(|r| r.has_final_response)).into();
    if status == "error" {
        if let Some(message) = receipt.and_then(|r| r.error.as_deref()) {
            doc["error"] = message.into();
        }
    } else if status == "completed" {
        if let Some(obj) = doc.as_object_mut() {
            obj.remove("error");
        }
    }
    let rounds = items(doc, "modelRounds", "model_rounds");
    let count = rounds.len();
    for (index, round) in rounds.iter_mut().enumerate() {
        let last = index + 1 == count;
        if last && !matches!(round["status"].as_str(), Some("completed" | "error" | "cancelled")) {
            round["status"] = status.into();
        } else {
            cancel_unfinished(round);
        }
        // A terminal turn does not certify an unrecorded tool result.
        for tool in items(round, "toolItems", "tool_items") {
            cancel_unfinished(tool);
        }
        for (c, s) in [
            ("textItems", "text_items"),
            ("thinkingItems", "thinking_items"),
        ] {
            for content in items(round, c, s) {
                if last && status == "completed" {
                    content["status"] = "completed".into();
                } else {
                    cancel_unfinished(content);
                }
                for k in ["isStreaming", "is_streaming"] {
                    if content[k] == true {
                        content[k] = false.into()
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn completed_without_final_response_does_not_certify_a_running_tool() {
        let receipt = TurnReceipt::new(
            "s", "t", &flint_kernel::KernelTurnOutcome::Completed(String::new()),
        );
        let mut doc = json!({
            "status": "inprogress", "has_final_response": true,
            "model_rounds": [{"status": "streaming", "tool_items": [
                {"status": "running"}, {"status": "completed", "tool_result": {"value": 42}}
            ]}]
        });
        settle_turn(&mut doc, Some(&receipt));
        assert_eq!(doc["status"], "completed");
        assert_eq!(doc["hasFinalResponse"], false);
        assert!(doc.get("has_final_response").is_none());
        let tools = &doc["model_rounds"][0]["tool_items"];
        assert_eq!(tools[0], json!({"status": "cancelled"}));
        assert_eq!(tools[1]["tool_result"]["value"], 42);
    }

    #[test]
    fn legacy_receipt_does_not_substitute_restart_time() {
        let receipt: TurnReceipt = serde_json::from_value(json!({
            "session_id":"s", "turn_id":"t", "status":"completed", "has_final_response":true
        })).unwrap();
        let mut doc = json!({"status":"inprogress"});
        settle_turn(&mut doc, Some(&receipt));
        assert_eq!(doc["status"], "completed");
        assert!(doc.get("endTime").is_none());
    }

    #[test]
    fn restart_arbitrates_exact_receipts_and_repeated_recovery_is_idempotent() {
        use flint_kernel::KernelTurnOutcome as Outcome;
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let bucket = root.join("workspaces/default");
        let kernel = root.join("kernel_sessions");
        let store = SessionStore::new(root.clone());
        store.kernel_sessions_root.set(kernel.clone()).unwrap();
        let repair = store.history_repair(&bucket, true);
        for (case, (identity, outcome, expected, reason)) in [
            ("missing", None, TurnStatus::Cancelled, "interrupted"),
            ("wrong_session", Some(Outcome::Completed("answer".into())), TurnStatus::Cancelled, "interrupted"),
            ("wrong_turn", Some(Outcome::Completed("answer".into())), TurnStatus::Cancelled, "interrupted"),
            ("exact", Some(Outcome::Completed("answer + unseen tail".into())), TurnStatus::Completed, "complete"),
            ("exact", Some(Outcome::Cancelled), TurnStatus::Cancelled, "cancelled"),
            ("exact", Some(Outcome::Error("provider failed".into())), TurnStatus::Error, "error"),
            ("exact", Some(Outcome::Aborted("blocked".into())), TurnStatus::Error, "error"),
            ("exact", Some(Outcome::ContextFull("full".into())), TurnStatus::Error, "error"),
        ].into_iter().enumerate() {
            let sid = &format!("recovery-session-{case}");
            let state = kernel.join(sid).join(".state");
            fs::create_dir_all(&state).unwrap();
            fs::create_dir_all(session_turns_dir(&bucket, sid)).unwrap();
            let path = session_turn_path(&bucket, sid, 1);
            let head = session_metadata_path(&bucket, sid);
            let record = json!({
                "sessionId": sid, "turnId": "current", "turnIndex": 1,
                "status": "inprogress", "persistenceWriter": "writer-dead",
                "modelRounds": [{"turnId":"current", "status":"streaming", "textItems":[
                    {"content":"ans"}, {"content":"wer", "isStreaming":true, "status":"streaming"}
                ]}], "extension": 42
            });
            atomic_write_json(&path, &record).unwrap();
            let catalog = json!({
                "sessionId":sid, "lastTurn":{"turnId":"current", "turnIndex":1, "status":"inprogress"}
            });
            atomic_write_json(&head, &catalog).unwrap();
            atomic_write_json(&state.join("meta.json"), &json!({
                "turn":2, "status":"completed", "finish_summary":"answer",
                "last_model_usage":{"turn_id":"current"}
            })).unwrap();
            let ended = 1_700_000_000_123u64 + case as u64;
            let expected_end = (identity == "exact").then_some(ended);
            if let Some(outcome) = &outcome {
                let mut receipt = TurnReceipt::new(
                    if identity == "wrong_session" { "other" } else { sid },
                    if identity == "wrong_turn" { "previous" } else { "current" },
                    outcome,
                );
                assert!(receipt.ended_at_ms > 0);
                receipt.ended_at_ms = ended;
                let target = TurnReceipt::path(&kernel.join(sid), "current");
                fs::create_dir_all(target.parent().unwrap()).unwrap();
                atomic_write_json(&target, &json!(receipt)).unwrap();
                let later = TurnReceipt::new(sid, "later", &Outcome::Cancelled);
                atomic_write_json(&TurnReceipt::path(&kernel.join(sid), "later"), &json!(later)).unwrap();
            }
            let mut metadata: SessionMetadata = serde_json::from_value(catalog.clone()).unwrap();
            let (rows, _, _) =
                project_view(&bucket, sid, None, &mut metadata, false, Some(&repair)).unwrap();
            assert_eq!(rows[0].status, expected);
            assert_eq!(rows[0].end_time, expected_end);
            assert_eq!(metadata.last_turn.as_ref().unwrap().end_time, expected_end);
            assert_eq!(metadata.last_turn.unwrap().status, expected);
            let disk: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            let settled_head: Value = serde_json::from_slice(&fs::read(&head).unwrap()).unwrap();
            assert_eq!(settled_head["lastTurn"]["status"], json!(expected));
            assert_eq!(disk["endTime"], json!(expected_end));
            assert_eq!(settled_head["lastTurn"]["endTime"], json!(expected_end));
            assert_eq!(settled_head["lastFinishedAt"], json!(expected_end));
            assert_eq!(disk["status"], json!(expected));
            assert_eq!(disk["extension"], 42);
            assert!(disk.get("persistenceWriter").is_none());
            let round = &disk["modelRounds"][0];
            assert_eq!(round["status"], json!(expected));
            assert_eq!(round["textItems"][1]["isStreaming"], false);
            assert_eq!(disk["finishReason"], reason);
            assert_eq!(disk["hasFinalResponse"], expected == TurnStatus::Completed);
            if expected == TurnStatus::Error {
                assert_eq!(disk["error"], outcome.as_ref().unwrap().summary_text());
            }

            // Simulate death between the turn rename and catalog publication.
            let before = fs::read(&path).unwrap();
            atomic_write_json(&head, &catalog).unwrap();
            if outcome.is_some() {
                fs::remove_file(TurnReceipt::path(&kernel.join(sid), "current")).unwrap();
            }
            SESSION_METADATA_CACHE.lock().unwrap().remove(&head);
            let restarted = SessionStore::new(root.clone());
            restarted.kernel_sessions_root.set(kernel.clone()).unwrap();
            let again = restarted.history_repair(&bucket, true);
            for _ in 0..2 {
                let mut metadata = read_session_metadata(&bucket, sid).unwrap().unwrap();
                let (rows, _, _) = project_view(&bucket, sid, None, &mut metadata, false, Some(&again)).unwrap();
                assert_eq!(rows[0].status, expected);
                assert_eq!(rows[0].end_time, expected_end);
                assert_eq!(metadata.last_turn.as_ref().unwrap().end_time, expected_end);
                assert_eq!(metadata.last_turn.unwrap().status, expected);
                assert_eq!(fs::read(&path).unwrap(), before);
                let current: Value = serde_json::from_slice(&fs::read(&head).unwrap()).unwrap();
                assert_eq!(current, settled_head);
            }
        }
        fs::remove_dir_all(root).unwrap();
    }
}

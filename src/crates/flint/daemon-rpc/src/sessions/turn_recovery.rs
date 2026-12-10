//! Lazy maintenance of abandoned FlowChat snapshots. Never cancel a runtime,
//! advance its clock, replay a tool, or synthesize a successful tool result.
use super::*;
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
                interrupt(&mut doc);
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
            if self.read_lock.is_some() && row.status == TurnStatus::Cancelled {
                if let Some(meta) = &mut meta {
                    if mark_last_interrupted(meta, row) {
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
// have written. Patch just its status on disk, as for the turn itself.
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
    if !matches!(
        head["status"].as_str(),
        Some("inprogress" | "inProgress" | "in_progress")
    ) || head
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
    head["status"] = "cancelled".into();
    atomic_write_json(&path, &doc)?;
    if let Ok(mut cache) = SESSION_METADATA_CACHE.lock() {
        cache.remove(&path);
    }
    invalidate_bucket_cache(bucket);
    Ok(true)
}

fn is_repaired(t: &ViewTurn) -> bool {
    t.status == TurnStatus::Cancelled && t.finish_reason.as_deref() == Some("interrupted")
}

fn stale_head(meta: &SessionMetadata, row: &DialogTurnData) -> bool {
    meta.session_id == row.session_id
        && meta.last_turn.as_ref().is_some_and(|last| {
            last.status == TurnStatus::InProgress
                && last.recovery_pending != Some(true)
                && last.turn_id == row.turn_id
                && last.turn_index == row.turn_index
        })
}

pub(super) fn mark_last_interrupted(meta: &mut SessionMetadata, row: &DialogTurnData) -> bool {
    if !stale_head(meta, row) {
        return false;
    }
    if let Some(last) = &mut meta.last_turn {
        last.status = TurnStatus::Cancelled;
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

fn interrupt(doc: &mut Value) {
    doc["status"] = "cancelled".into();
    if let Some(obj) = doc.as_object_mut() {
        obj.remove("persistenceWriter");
    }
    if doc["finishReason"].is_null() && doc["finish_reason"].is_null() {
        doc["finishReason"] = "interrupted".into();
    }
    for round in items(doc, "modelRounds", "model_rounds") {
        cancel_unfinished(round);
        for tool in items(round, "toolItems", "tool_items") {
            cancel_unfinished(tool);
        }
        for (c, s) in [
            ("textItems", "text_items"),
            ("thinkingItems", "thinking_items"),
        ] {
            for content in items(round, c, s) {
                cancel_unfinished(content);
                for k in ["isStreaming", "is_streaming"] {
                    if content[k] == true {
                        content[k] = false.into()
                    }
                }
            }
        }
    }
}

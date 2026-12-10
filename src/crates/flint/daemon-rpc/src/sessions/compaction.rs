//! Reconcile the authoritative kernel DAG with the FlowChat turn cache. Read-only:
//! a renderer disconnect between the JSONL commit and its debounced save must not
//! lose a card, and a cache write must never modify the model's retained history.
use super::*;
use flint_kernel::{SessionEntryKind, SessionMeta, SessionTree};
use serde_json::json;

// Keep only the receipt delta for a file-backed turn. Do not pin the model
// transcript, assistant text, images or unrelated tool results in the view index.
pub(super) struct CardEdit {
    round: ModelRoundData,
    legacy: bool,
    manual: bool,
}

impl CardEdit {
    pub(super) fn apply(&self, turn: &mut DialogTurnData) {
        let tool = &self.round.tool_items[0];
        if self.manual {
            turn.kind = DialogTurnKind::ManualCompaction;
            turn.status = TurnStatus::Completed;
            turn.end_time = self.round.end_time;
        }
        if let Some(old) = turn
            .model_rounds
            .iter_mut()
            .flat_map(|r| &mut r.tool_items)
            .find(|t| {
                t.id == tool.id
                    || (self.legacy
                        && t.tool_name == "ContextCompression"
                        && t.tool_call.input["tokens_before"]
                            == tool.tool_call.input["tokens_before"])
            })
        {
            *old = tool.clone();
        } else {
            let pos = turn
                .model_rounds
                .partition_point(|r| r.start_time < self.round.start_time);
            turn.model_rounds.insert(pos, self.round.clone());
        }
    }
}

pub(super) fn remove_inactive_cards(turn: &mut DialogTurnData, ids: &HashSet<String>) {
    if ids.is_empty() {
        return;
    }
    for round in &mut turn.model_rounds {
        round
            .tool_items
            .retain(|t| t.tool_name != "ContextCompression" || !ids.contains(&t.id));
    }
    turn.model_rounds.retain(|r| {
        !r.id
            .strip_suffix("_round")
            .is_some_and(|id| ids.contains(id))
    });
}

pub(super) fn project_kernel_compactions(
    dir: &Path,
    meta: &mut SessionMetadata,
    turns: &mut Vec<ViewTurn>,
    revert: Option<usize>,
    scan: &mut ViewScan,
) -> Result<HashSet<String>, String> {
    #[cfg(test)]
    VIEW_KERNEL_SCANS.with(|n| n.set(n.get() + 1));
    let tree = match SessionTree::load_history_index(dir.join("session.jsonl")) {
        Ok(tree) => tree,
        Err(flint_kernel::SessionTreeError::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(HashSet::new())
        }
        Err(e) => return Err(format!("Failed to restore kernel history: {e}")),
    };
    let branch = tree.active_branch();
    let mut order = HashMap::new();
    let mut user_previews = HashMap::new();
    for e in &branch {
        let Some(tid) = e.turn_id.as_deref() else {
            continue;
        };
        let next = order.len();
        order.entry(tid).or_insert(next);
        if let SessionEntryKind::WireItem {
            display_hint: Some(h),
            ..
        } = &e.kind
        {
            if h.role.as_deref() == Some("user") {
                user_previews
                    .entry(tid)
                    .or_insert(h.preview.as_deref().unwrap_or(""));
            }
        }
    }
    let mut inactive_cards = HashSet::new();
    if branch.len() != tree.len() {
        let active: std::collections::HashSet<_> = branch.iter().map(|e| &e.id).collect();
        let mut inactive_manual = std::collections::HashSet::new();
        for e in tree.entries().filter(|e| !active.contains(&e.id)) {
            if let SessionEntryKind::Compaction {
                receipt: Some(r), ..
            } = &e.kind
            {
                inactive_cards.insert(r.id.clone());
                if r.trigger == "manual" {
                    if let Some(id) = e.turn_id.as_deref() {
                        inactive_manual.insert(id);
                    }
                }
            }
        }
        turns.retain(|t| {
            !(t.kind == DialogTurnKind::ManualCompaction
                && inactive_manual.contains(t.turn_id.as_str())
                && !order.contains_key(t.turn_id.as_str()))
        });
        for turn in turns.iter_mut() {
            remove_inactive_cards(&mut turn.body, &inactive_cards);
        }
        if meta
            .current_context_usage
            .as_ref()
            .and_then(|v| v["turnId"].as_str())
            .is_some_and(|id| !order.contains_key(id))
        {
            meta.current_context_usage = None;
        }
    }
    let mut count = 0;
    for e in &branch {
        let SessionEntryKind::Compaction {
            summary,
            tokens_before,
            receipt,
            ..
        } = &e.kind
        else {
            continue;
        };
        let Some(tid) = e.turn_id.as_deref() else {
            continue;
        };
        let r = receipt.as_ref();
        let existing = turns.iter().position(|t| t.turn_id == tid);
        let index = existing
            .map(|i| turns[i].turn_index)
            .or_else(|| r.map(|r| r.turn_index as usize))
            .unwrap_or(order[tid]);
        if revert.is_some_and(|boundary| index >= boundary) {
            continue;
        }
        count += 1;
        let manual = r.map(|r| r.trigger == "manual").unwrap_or_else(|| {
            existing.is_some_and(|i| turns[i].kind == DialogTurnKind::ManualCompaction)
                || !user_previews.contains_key(tid)
        });
        let finished = e.timestamp_ms;
        let started = finished.saturating_sub(r.map_or(0, |r| r.duration_ms));
        let i = match existing {
            Some(i) => i,
            None => {
                // A headless/manual operation may never have had a renderer turn.
                turns.push(ViewTurn::new(None, serde_json::from_value(json!({
                    "turnId":tid, "turnIndex":index, "sessionId":meta.session_id, "timestamp":started,
                    "startTime":started, "endTime":finished, "status":"completed",
                    "kind": if manual { "manual_compaction" } else { "user_dialog" },
                    "userMessage":{"id":format!("{tid}_input"),"timestamp":started,
                        "content":if manual { "/compact" } else { user_previews.get(tid).copied().unwrap_or("") }},
                })).map_err(|e| format!("Failed to restore compaction turn: {e}"))?));
                turns.len() - 1
            }
        };
        let turn = &mut turns[i];
        let id = r.map(|r| &r.id).unwrap_or(&e.id);
        let tool: ToolItemData = serde_json::from_value(json!({
            "id":id, "toolName":"ContextCompression", "startTime":started, "endTime":finished, "status":"completed",
            "toolCall":{"id":id,"input":{"trigger":r.map(|r| r.trigger.as_str()).unwrap_or(if manual {"manual"} else {"auto"}),
                "tokens_before":tokens_before,"context_window":r.map(|r| r.context_window)}},
            "toolResult":{"success":true,"result":{"applied":true,"compression_count":count,
                "tokens_before":tokens_before,"tokens_after":r.map(|r| r.tokens_after),
                "summary_content":summary,"has_summary":true,"summary_source":r.map(|r| &r.summary_source)}}
        })).map_err(|e| format!("Invalid compression card: {e}"))?;
        let round = serde_json::from_value(json!({
            "id":format!("{id}_round"),"turnId":tid,"timestamp":started,"startTime":started,
            "endTime":finished,"status":"completed","toolItems":[tool]
        }))
        .map_err(|e| format!("Invalid compression round: {e}"))?;
        let edit = CardEdit {
            round,
            legacy: receipt.is_none(),
            manual,
        };
        edit.apply(&mut turn.body);
        if scan.record_edits && turn.path.is_some() {
            turn.edits.push(edit);
        }
        if let Some(r) = r {
            set_usage(
                meta,
                json!({"turnId":tid,"source":"context_compression","inputTokens":r.tokens_after,
                "totalTokens":r.tokens_after,"maxContextTokens":r.context_window,"timestamp":finished}),
            );
        }
    }
    if let Some(usage) = scan
        .optional_json::<SessionMeta>(&dir.join(".state/meta.json"))
        .and_then(|m| m.last_model_usage)
    {
        if branch.iter().any(|e| e.id == usage.leaf_id)
            && turns.iter().any(|t| t.turn_id == usage.turn_id)
        {
            set_usage(
                meta,
                json!({"turnId":usage.turn_id,"source":"model_request","inputTokens":usage.input_tokens,"estimated":usage.estimated,
                "outputTokens":usage.output_tokens,"totalTokens":usage.input_tokens.saturating_add(usage.output_tokens),
                "maxContextTokens":usage.context_window,"timestamp":usage.timestamp_ms}),
            );
        }
    }
    turns.sort_by_key(|t| (t.turn_index, t.timestamp));
    Ok(inactive_cards)
}

fn set_usage(meta: &mut SessionMetadata, usage: Value) {
    if meta
        .current_context_usage
        .as_ref()
        .and_then(|v| v["timestamp"].as_u64())
        .unwrap_or(0)
        <= usage["timestamp"].as_u64().unwrap_or(0)
    {
        meta.current_context_usage = Some(usage);
    }
}

pub(crate) fn compression_counts(turns: &[DialogTurnData]) -> (usize, usize) {
    let (mut manual, mut auto) = (0, 0);
    for t in turns {
        let mut has_card = false;
        let mut ids = std::collections::HashSet::new();
        for item in t
            .model_rounds
            .iter()
            .flat_map(|r| &r.tool_items)
            .filter(|i| i.tool_name == "ContextCompression")
        {
            has_card = true;
            let Some(result) = &item.tool_result else {
                continue;
            };
            if !result.success
                || result.result["applied"] == false
                || result.result["has_summary"] == false
                || !ids.insert(&item.id)
            {
                continue;
            }
            if t.kind == DialogTurnKind::ManualCompaction
                || item.tool_call.input["trigger"] == "manual"
            {
                manual += 1;
            } else {
                auto += 1;
            }
        }
        // Old hosts sometimes persisted only the maintenance turn, without a card.
        if !has_card
            && t.kind == DialogTurnKind::ManualCompaction
            && t.status == TurnStatus::Completed
        {
            manual += 1;
        }
    }
    (manual, auto)
}

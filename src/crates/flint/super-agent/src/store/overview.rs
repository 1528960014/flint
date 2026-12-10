//! A list projection, not a source of mandates or handoff receipts.
//! Read only open records, their actionable context, and a recent terminal
//! window. The full get/list APIs and the scheduler never use this projection.
use super::*;
use crate::types::OverviewTotals;
use serde::Serialize;
use std::io::{self, Write};

const RECENT_TERMINAL: usize = 20;
// Reserve room for the roster, timeline and other sections. Open runs,
// pending approvals and alerts take precedence over any byte target.
const RUN_LIST_BYTES: usize = 64 * 1024;
const WORKER_COLUMNS: &str =
    "id, mission_id, lead_assistant_id, item_id, template_id, role_name, title,
    engine, layer, status, uses_worktree, worktree_id, worktree_path, branch,
    claim_key, depends_on_json, retry_round, mandate_json, handoff_json,
    started_at, updated_at, finished_at, superseded_by";

// 0 = mandatory. 1..=20 = the smallest recent-history window that includes
// this row. A parent inherits its child's priority, so shrinking the window
// cannot orphan a board card. Upstream dependencies inherit the rank too;
// UNION deduplicates (ID, rank), even in cyclic legacy data. Rank only IDs.
const VISIBLE: &str = "
WITH RECURSIVE alert_ref AS (
    SELECT j.value FROM proactive_alerts a,
        json_each(CASE WHEN json_valid(a.related_item_ids_json) THEN a.related_item_ids_json END) j
        WHERE a.status='active'
    UNION ALL SELECT j.atom FROM proactive_alerts a,
        json_tree(CASE WHEN json_valid(a.draft_action_json) THEN a.draft_action_json END) j
        WHERE a.status='active' AND j.type='text' AND (
            j.key IN ('workerId','missionId','upstreamMissionId','delegationId','approvalId')
            OR j.path IN ('$.workerIds','$.upstreamMissionIds','$.cancelledMissionIds','$.approvalIds'))
    UNION ALL SELECT j.value FROM active_threads t,
        json_each(CASE WHEN json_valid(t.item_ids_json) THEN t.item_ids_json END) j
        WHERE t.status!='resolved'
), approval AS (
    SELECT mission_id, worker_id FROM approval_queue
    WHERE status IN ('pending','applying','needs_review') OR id IN alert_ref OR item_id IN alert_ref
), recent_worker AS (
    SELECT id, row_number() OVER (ORDER BY updated_at DESC, id DESC) n
    FROM (SELECT id, updated_at FROM worker_runs WHERE status IN ('merged','completed','failed','stopped')
          ORDER BY updated_at DESC, id DESC LIMIT ?1)
), recent_delegation AS (
    SELECT delegation_id, row_number() OVER (ORDER BY updated_at DESC, delegation_id DESC) n
    FROM (SELECT delegation_id, updated_at FROM delegations WHERE status IN ('completed','failed','cancelled')
          ORDER BY updated_at DESC, delegation_id DESC LIMIT ?1)
), recent_mission AS (
    SELECT id, row_number() OVER (ORDER BY updated_at DESC, id DESC) n
    FROM (SELECT id, updated_at FROM missions WHERE status IN ('completed','failed','cancelled')
          ORDER BY updated_at DESC, id DESC LIMIT ?1)
), worker_graph(rid, n) AS (
    SELECT id, 0 FROM worker_runs WHERE status NOT IN ('merged','completed','failed','stopped')
      OR runtime_live=1 OR id IN (SELECT worker_id FROM approval) OR id IN alert_ref OR item_id IN alert_ref
    UNION SELECT * FROM recent_worker
    UNION SELECT j.value, g.n FROM worker_graph g JOIN worker_runs w ON w.id=g.rid,
        json_each(CASE WHEN json_valid(w.depends_on_json) THEN w.depends_on_json END) j WHERE j.type='text'
), visible_worker(rid, window_rank) AS (
    SELECT rid, min(n) FROM worker_graph GROUP BY rid
), visible_delegation(rid, window_rank) AS (
    SELECT delegation_id, min(n) FROM (
        SELECT delegation_id, 0 n FROM delegations WHERE status NOT IN ('completed','failed','cancelled')
          OR mission_id IN (SELECT mission_id FROM approval)
          OR delegation_id IN alert_ref OR mission_id IN alert_ref
        UNION ALL SELECT * FROM recent_delegation) GROUP BY delegation_id
), mission_graph(rid, n) AS (
    SELECT id, 0 FROM missions WHERE status NOT IN ('completed','failed','cancelled')
      OR id IN (SELECT mission_id FROM approval) OR id IN alert_ref OR item_id IN alert_ref
    UNION SELECT * FROM recent_mission
    UNION SELECT w.mission_id, v.window_rank FROM visible_worker v JOIN worker_runs w ON w.id=v.rid
    UNION SELECT d.mission_id, v.window_rank FROM visible_delegation v JOIN delegations d ON d.delegation_id=v.rid
    UNION SELECT j.value, g.n FROM mission_graph g JOIN missions m ON m.id=g.rid,
        json_each(CASE WHEN json_valid(m.depends_on_json) THEN m.depends_on_json END) j WHERE j.type='text'
), visible_mission(rid, window_rank) AS (
    SELECT rid, min(n) FROM mission_graph GROUP BY rid
)";

pub(crate) struct OverviewRuns {
    pub missions: Vec<MissionRecord>,
    pub workers: Vec<WorkerRunRecord>,
    pub delegations: Vec<DelegationRecord>,
    pub totals: OverviewTotals,
    pub pending_approvals: Vec<ApprovalItem>,
    pub active_alerts: Vec<ProactiveAlert>,
    pub active_threads: Vec<ActiveThreadEntry>,
}

struct ListQuery {
    columns: &'static str,
    table: &'static str,
    visible: &'static str,
    id: &'static str,
    mission: &'static str,
    order: &'static str,
}

impl ListQuery {
    fn read<T>(
        &self,
        db: &Connection,
        detail: Option<&str>,
        parse: fn(&Row<'_>) -> rusqlite::Result<T>,
    ) -> Result<Vec<(usize, T)>> {
        let Self {
            columns,
            table,
            visible,
            id,
            mission,
            order,
        } = self;
        let (sql, arg) = match detail {
            Some(mid) => (
                format!("SELECT {columns}, 0 AS window_rank FROM {table} WHERE {mission}=?1 ORDER BY {order}"),
                rusqlite::types::Value::Text(mid.to_owned()),
            ),
            None => (
                format!("{VISIBLE} SELECT {columns}, v.window_rank FROM {visible} v JOIN {table} ON {id}=v.rid ORDER BY {order}"),
                rusqlite::types::Value::Integer(RECENT_TERMINAL as i64),
            ),
        };
        let mut stmt = db.prepare(&sql)?;
        let rows = stmt.query_map([arg], |r| Ok((r.get("window_rank")?, parse(r)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}

const MISSIONS: ListQuery = ListQuery {
    columns: MISSION_COLUMNS,
    table: "missions",
    visible: "visible_mission",
    id: "id",
    mission: "id",
    order: "updated_at DESC, id DESC",
};
const WORKERS: ListQuery = ListQuery {
    columns: WORKER_COLUMNS,
    table: "worker_runs",
    visible: "visible_worker",
    id: "id",
    mission: "mission_id",
    order: "layer, started_at, id",
};
const DELEGATIONS: ListQuery = ListQuery {
    columns: DELEGATION_COLUMNS,
    table: "delegations d",
    visible: "visible_delegation",
    id: "delegation_id",
    mission: "mission_id",
    order: "updated_at DESC, delegation_id DESC",
};

#[derive(Default)]
struct CountBytes(usize);
impl Write for CountBytes {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 += buf.len();
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl SuperAgentStore {
    pub(crate) fn overview_runs(&self, detail: Option<&str>) -> Result<OverviewRuns> {
        let mut db = self.connect()?;
        let tx = db.transaction()?;
        let mut totals = tx.query_row(
            "SELECT (SELECT COUNT(*) FROM missions), (SELECT COUNT(*) FROM worker_runs),
                    (SELECT COUNT(*) FROM delegations)",
            [],
            |r| {
                Ok(OverviewTotals {
                    missions: r.get(0)?,
                    workers: r.get(1)?,
                    delegations: r.get(2)?,
                    recent_terminal_window: None,
                })
            },
        )?;
        let mut missions = MISSIONS.read(&tx, detail, read_mission)?;
        let mut workers = WORKERS.read(&tx, detail, read_worker)?;
        let mut delegations = DELEGATIONS.read(&tx, detail, read_delegation)?;
        // Action rows and their run references must come from one snapshot:
        // otherwise an approval arriving between queries could point to an
        // archived worker the dashboard was never sent.
        let mut pending_approvals = Vec::new();
        for status in [
            ApprovalStatus::Pending,
            ApprovalStatus::Applying,
            ApprovalStatus::NeedsReview,
        ] {
            pending_approvals.extend(Self::list_approvals_on(&tx, Some(status))?);
        }
        let active_alerts = Self::list_alerts_on(&tx, Some(ProactiveAlertStatus::Active))?;
        let active_threads = Self::list_active_threads_on(&tx, false)?;
        tx.commit()?;
        drop(db);

        let mut depth = RECENT_TERMINAL;
        if detail.is_none() {
            for (_, m) in &mut missions {
                preview(&mut m.summary, 320);
                for s in m.artifacts.iter_mut().filter_map(|a| a.summary.as_mut()) {
                    preview(s, 256);
                }
            }
            for (_, d) in &mut delegations {
                preview(&mut d.summary, 320);
                if let Some(s) = &mut d.last_report {
                    preview(s, 256);
                }
            }
            for (_, w) in &mut workers {
                for s in [
                    &mut w.mandate.summary,
                    &mut w.mandate.goal,
                    &mut w.mandate.done_means,
                ] {
                    preview(s, 320);
                }
                if let Some(h) = &mut w.handoff {
                    preview(&mut h.summary, 256);
                }
            }
            let mut bytes = [0usize; RECENT_TERMINAL + 1];
            measure(&missions, &mut bytes)?;
            measure(&workers, &mut bytes)?;
            measure(&delegations, &mut bytes)?;
            let mut used = bytes[0];
            depth = bytes[1..]
                .iter()
                .take_while(|n| {
                    used = used.saturating_add(**n);
                    used <= RUN_LIST_BYTES
                })
                .count();
            totals.recent_terminal_window = Some(depth);
        }
        Ok(OverviewRuns {
            missions: keep(missions, depth),
            workers: keep(workers, depth),
            delegations: keep(delegations, depth),
            totals,
            pending_approvals,
            active_alerts,
            active_threads,
        })
    }
}

fn keep<T>(rows: Vec<(usize, T)>, depth: usize) -> Vec<T> {
    rows.into_iter()
        .filter(|(i, _)| *i <= depth)
        .map(|(_, r)| r)
        .collect()
}

fn measure<T: Serialize>(
    rows: &[(usize, T)],
    sizes: &mut [usize; RECENT_TERMINAL + 1],
) -> Result<()> {
    for (rank, row) in rows {
        let mut n = CountBytes(1); // separator
        serde_json::to_writer(&mut n, row)?;
        sizes[*rank] = sizes[*rank].saturating_add(n.0);
    }
    Ok(())
}

/// Byte-bounded even for non-ASCII reports. Keep both the task and its outcome.
pub(crate) fn preview(text: &mut String, budget: usize) {
    if text.len() > budget {
        let keep = budget - " … ".len();
        let head = text.floor_char_boundary(keep * 2 / 3);
        let tail = text.ceil_char_boundary(text.len() - keep / 3);
        *text = format!("{} … {}", &text[..head], &text[tail..]);
    }
}

//! Only the trusted origin on a Chief delegation can receive its results. Neither
//! the L1 binding nor the (caller-selectable) workflow ID is a return address.

use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};

use super::{read_delegation, SuperAgentStore, DELEGATION_COLUMNS};
use crate::types::{ChiefDeliveryTarget, DelegationRecord, MissionRecord, WorkerMandate};

// A relay without an explicit workflow inherits the root mission ID. Include
// that root, but never pool unrelated standalone missions (NULL workflow_id).
const GROUP: &str = "FROM missions m JOIN delegations d ON d.mission_id = m.id
    WHERE (m.workflow_id = ?1 OR (m.workflow_id IS NULL AND m.id = ?1))
      AND m.delegated_by_chief = 1
      AND CASE WHEN json_valid(d.mandate_json) THEN
        json_extract(d.mandate_json, '$.chiefDelivery.sessionId') = ?2 AND
        json_extract(d.mandate_json, '$.chiefDelivery.workspaceId') = ?3
      END";

// 缺失或非整数代际统一视为 0，确保兼容升级前只写了 chiefDeliveryClaimed 的历史数据。
const GEN_EXPR: &str = "CASE WHEN json_type(d.mandate_json, '$.chiefDeliveryGeneration') = 'integer'
    THEN json_extract(d.mandate_json, '$.chiefDeliveryGeneration') ELSE 0 END";

const COHORT_FILTER: &str = "AND CASE WHEN json_type(d.mandate_json, '$.chiefDeliveryGeneration') = 'integer'
    THEN json_extract(d.mandate_json, '$.chiefDeliveryGeneration') ELSE 0 END = ?4";

const UNCONSUMED_FILTER: &str = "json_type(d.mandate_json, '$.chiefDeliveryClaimed') IS NULL
    AND json_type(d.mandate_json, '$.chiefDeliveryBatch') IS NULL
    AND json_type(d.mandate_json, '$.chiefDeliverySealed') IS NULL";

struct Origin {
    workflow: String,
    target: ChiefDeliveryTarget,
    failed: bool,
    generation: i64,
    batch_id: Option<String>,
    is_winner: bool,
    consumed: bool,
}

fn origin(db: &Connection, id: &str) -> Result<Option<Origin>> {
    let row = db
        .query_row(
            "SELECT COALESCE(m.workflow_id, m.id), d.status = 'failed', d.mandate_json
             FROM delegations d JOIN missions m ON m.id = d.mission_id
             WHERE d.delegation_id = ?1 AND m.delegated_by_chief = 1
               AND d.status IN ('completed', 'failed') AND m.status != 'cancelled'",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get::<_, String>(2)?)),
        )
        .optional()?;
    let Some((workflow, failed, raw)) = row else {
        return Ok(None);
    };
    let Ok(mandate) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return Ok(None);
    };
    let Some(binding) = mandate.get("chiefDelivery").filter(|v| v.is_object()) else {
        return Ok(None);
    };
    let Ok(target) = serde_json::from_value::<ChiefDeliveryTarget>(binding.clone()) else {
        return Ok(None);
    };
    if target.session_id.trim().is_empty() || target.workspace_id.trim().is_empty() {
        return Ok(None);
    }
    let generation = mandate
        .get("chiefDeliveryGeneration")
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(0);
    let batch_id = mandate
        .get("chiefDeliveryBatch")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    let is_winner = mandate.get("chiefDeliveryClaimed").is_some();
    let consumed =
        is_winner || mandate.get("chiefDeliveryBatch").is_some() || mandate.get("chiefDeliverySealed").is_some();
    Ok(Some(Origin {
        workflow,
        target,
        failed,
        generation,
        batch_id,
        is_winner,
        consumed,
    }))
}

/// 为新派发的 Chief delegation 分配所属投递代际。
/// 当同一 `(workflow, workspaceId, sessionId)` 存在已结算批次时递增代际，
/// 使补派任务与旧批次（包括历史遗留的未消费失败记录）彻底隔离，
/// 同时保证同一批次内并发派发的多个步骤落入同一代际一起等待齐活。
pub(super) fn encode_mandate_for_insert(
    tx: &Transaction<'_>,
    mission: &MissionRecord,
    mandate: &WorkerMandate,
) -> Result<String> {
    if !mission.delegated_by_chief {
        return Ok(serde_json::to_string(mandate)?);
    }
    let Some(workflow_id) = mission.workflow_id.as_deref() else {
        return Ok(serde_json::to_string(mandate)?);
    };
    let Some(target) = mandate.chief_delivery.as_ref() else {
        return Ok(serde_json::to_string(mandate)?);
    };
    if target.session_id.trim().is_empty() || target.workspace_id.trim().is_empty() {
        return Ok(serde_json::to_string(mandate)?);
    }
    let next_gen: i64 = tx.query_row(
        &format!(
            "SELECT COALESCE(MAX({GEN_EXPR}) + 1, 0) {GROUP}
               AND (json_type(d.mandate_json, '$.chiefDeliveryClaimed') IS NOT NULL
                 OR json_type(d.mandate_json, '$.chiefDeliveryBatch') IS NOT NULL
                 OR json_type(d.mandate_json, '$.chiefDeliverySealed') IS NOT NULL)"
        ),
        params![workflow_id, target.session_id, target.workspace_id],
        |row| row.get(0),
    )?;
    if next_gen <= 0 {
        return Ok(serde_json::to_string(mandate)?);
    }
    let mut value = serde_json::to_value(mandate)?;
    if let Some(obj) = value.as_object_mut() {
        obj.insert(
            "chiefDeliveryGeneration".to_owned(),
            serde_json::Value::from(next_gen),
        );
    }
    Ok(serde_json::to_string(&value)?)
}

impl SuperAgentStore {
    /// Atomically elect one terminal callback per (workflow, Chief workspace, session, generation).
    /// A failed callback may win immediately, including after downstream cancellation;
    /// a completed callback must never win for a partial, failed or cancelled batch.
    pub fn claim_chief_delivery(&self, delegation_id: &str) -> Result<Option<ChiefDeliveryTarget>> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(origin) = origin(&tx, delegation_id)? else {
            return Ok(None);
        };
        if origin.consumed {
            return Ok(None);
        }
        let target = origin.target;
        let eligible: bool = tx.query_row(
            &format!(
                "SELECT count(*) > 0
                    AND max(NOT ({UNCONSUMED_FILTER})) = 0
                    AND (?5 OR min(d.status = 'completed' AND m.status = 'completed'))
                 {GROUP} {COHORT_FILTER}"
            ),
            params![
                origin.workflow,
                target.session_id,
                target.workspace_id,
                origin.generation,
                origin.failed
            ],
            |row| row.get(0),
        )?;
        if !eligible {
            return Ok(None);
        }
        // 保持未知字段及执行/活动时间戳不变：
        // 1) 胜出记录打 chiefDeliveryClaimed（兼容旧版与区分胜出者/同批兄弟）并写入 chiefDeliveryBatch；
        // 2) 同代际内已进入终态且未取消的兄弟记录统一归入本次 chiefDeliveryBatch；
        // 3) 同代际内尚未终态或已取消的其余记录标记 chiefDeliverySealed，避免后续迟到再重复唤醒。
        tx.execute(
            "UPDATE delegations SET mandate_json = json_set(
                mandate_json,
                '$.chiefDeliveryClaimed', json('true'),
                '$.chiefDeliveryBatch', ?1
             ) WHERE delegation_id = ?1",
            [delegation_id],
        )?;
        tx.execute(
            &format!(
                "UPDATE delegations SET mandate_json = json_set(
                    mandate_json, '$.chiefDeliveryBatch', ?5
                 ) WHERE delegation_id IN (
                    SELECT d.delegation_id {GROUP} {COHORT_FILTER}
                      AND d.delegation_id != ?5
                      AND {UNCONSUMED_FILTER}
                      AND d.status IN ('completed', 'failed')
                      AND m.status != 'cancelled'
                 )"
            ),
            params![
                origin.workflow,
                target.session_id,
                target.workspace_id,
                origin.generation,
                delegation_id
            ],
        )?;
        tx.execute(
            &format!(
                "UPDATE delegations SET mandate_json = json_set(
                    mandate_json, '$.chiefDeliverySealed', ?5
                 ) WHERE delegation_id IN (
                    SELECT d.delegation_id {GROUP} {COHORT_FILTER}
                      AND d.delegation_id != ?5
                      AND {UNCONSUMED_FILTER}
                 )"
            ),
            params![
                origin.workflow,
                target.session_id,
                target.workspace_id,
                origin.generation,
                delegation_id
            ],
        )?;
        tx.commit()?;
        Ok(Some(target))
    }

    /// Read terminal reports for the winning callback's batch only, in dispatch order.
    /// A mismatched target, unclaimed ID or losing sibling returns an empty list.
    pub fn chief_delivery_group(
        &self,
        delegation_id: &str,
        target: &ChiefDeliveryTarget,
    ) -> Result<Vec<DelegationRecord>> {
        let mut db = self.connect()?;
        let tx = db.transaction()?;
        let Some(origin) = origin(&tx, delegation_id)? else {
            return Ok(Vec::new());
        };
        if !origin.is_winner || origin.target != *target {
            return Ok(Vec::new());
        }
        let rows = if let Some(batch_id) = origin.batch_id.as_deref() {
            let mut stmt = tx.prepare(&format!(
                "SELECT {DELEGATION_COLUMNS} {GROUP} {COHORT_FILTER}
                   AND json_extract(d.mandate_json, '$.chiefDeliveryBatch') = ?5
                   AND d.status IN ('completed', 'failed') AND m.status != 'cancelled'
                 ORDER BY d.rowid"
            ))?;
            let mapped = stmt.query_map(
                params![
                    origin.workflow,
                    target.session_id,
                    target.workspace_id,
                    origin.generation,
                    batch_id
                ],
                read_delegation,
            )?;
            mapped.collect::<rusqlite::Result<Vec<_>>>()?
        } else {
            // 兼容历史数据：旧版胜出记录仅写入了 chiefDeliveryClaimed，未写入 chiefDeliveryBatch。
            let mut stmt = tx.prepare(&format!(
                "SELECT {DELEGATION_COLUMNS} {GROUP} {COHORT_FILTER}
                   AND json_type(d.mandate_json, '$.chiefDeliveryBatch') IS NULL
                   AND d.status IN ('completed', 'failed') AND m.status != 'cancelled'
                 ORDER BY d.rowid"
            ))?;
            let mapped = stmt.query_map(
                params![
                    origin.workflow,
                    target.session_id,
                    target.workspace_id,
                    origin.generation
                ],
                read_delegation,
            )?;
            mapped.collect::<rusqlite::Result<Vec<_>>>()?
        };
        Ok(rows)
    }
}

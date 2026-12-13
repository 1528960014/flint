//! Only the trusted origin on a Chief delegation can receive its results. Neither
//! the L1 binding nor the (caller-selectable) workflow ID is a return address.

use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};

use super::{read_delegation, SuperAgentStore, DELEGATION_COLUMNS};
use crate::types::{ChiefDeliveryTarget, DelegationRecord};

// A relay without an explicit workflow inherits the root mission ID. Include
// that root, but never pool unrelated standalone missions (NULL workflow_id).
const GROUP: &str = "FROM missions m JOIN delegations d ON d.mission_id = m.id
    WHERE (m.workflow_id = ?1 OR (m.workflow_id IS NULL AND m.id = ?1))
      AND m.delegated_by_chief = 1
      AND CASE WHEN json_valid(d.mandate_json) THEN
        json_extract(d.mandate_json, '$.chiefDelivery.sessionId') = ?2 AND
        json_extract(d.mandate_json, '$.chiefDelivery.workspaceId') = ?3
      END";

struct Origin {
    workflow: String,
    target: ChiefDeliveryTarget,
    failed: bool,
    claimed: bool,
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
    Ok(Some(Origin {
        workflow,
        target,
        failed,
        claimed: mandate.get("chiefDeliveryClaimed").is_some(),
    }))
}

impl SuperAgentStore {
    /// Atomically elect one terminal callback per (workflow, Chief workspace, session).
    /// A failed callback may win immediately, including after downstream cancellation;
    /// a completed callback must never win for a partial, failed or cancelled group.
    pub fn claim_chief_delivery(&self, delegation_id: &str) -> Result<Option<ChiefDeliveryTarget>> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(origin) = origin(&tx, delegation_id)? else {
            return Ok(None);
        };
        let target = origin.target;
        let eligible: bool = tx.query_row(
            &format!(
                "SELECT count(*) > 0
                    AND max(json_type(d.mandate_json, '$.chiefDeliveryClaimed') IS NOT NULL) = 0
                    AND (?4 OR min(d.status = 'completed' AND m.status = 'completed'))
                 {GROUP}"
            ),
            params![
                origin.workflow,
                target.session_id,
                target.workspace_id,
                origin.failed
            ],
            |row| row.get(0),
        )?;
        if !eligible || origin.claimed {
            return Ok(None);
        }
        // Keep unknown fields and the execution/activity timestamps untouched.
        tx.execute(
            "UPDATE delegations SET mandate_json = json_set(
                mandate_json, '$.chiefDeliveryClaimed', json('true')) WHERE delegation_id = ?1",
            [delegation_id],
        )?;
        tx.commit()?;
        Ok(Some(target))
    }

    /// Read terminal reports for the winning callback only, in dispatch order.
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
        if !origin.claimed || origin.target != *target {
            return Ok(Vec::new());
        }
        let mut stmt = tx.prepare(&format!(
            "SELECT {DELEGATION_COLUMNS} {GROUP}
               AND d.status IN ('completed', 'failed') AND m.status != 'cancelled'
             ORDER BY d.rowid"
        ))?;
        let rows = stmt.query_map(
            params![origin.workflow, target.session_id, target.workspace_id],
            read_delegation,
        )?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}

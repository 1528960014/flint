//! Consolidation policy for Memory 2.0.
//!
//! Consolidation is explicit, never background: it imports durable rules from a
//! read-only team/persona file, merges duplicates by marking the loser
//! superseded (never deleting history), and prunes only excess episodic entries
//! beyond a hard per-scope cap. The caller snapshots the result as one git
//! commit so `memory_workbench_consolidation_diff` and rollback stay exact.
//!
//! Every operation works through the Markdown store, so a consolidation crash
//! leaves the index rebuildable and the files valid.

use std::collections::HashMap;

use log::info;

use crate::error::MemoryResult;
use crate::markdown_store::{LocatedEntry, MarkdownStore};
use crate::text::text_similarity;
use crate::types::{MemoryDurability, MemoryScope};

/// Episodic entries kept per scope. Everything above this cap is pruned oldest
/// first; evergreen entries are never pruned.
const MAX_EPISODIC_PER_SCOPE: usize = 300;
/// Two entries at or above this text similarity in the same topic are merged.
const DUPLICATE_SIMILARITY: f32 = 0.92;

#[derive(Debug, Clone, Default)]
pub struct ConsolidationPlan {
    pub scope: Option<MemoryScope>,
    pub merged: usize,
    pub pruned: usize,
    pub imported: usize,
    pub skipped_imports: usize,
    pub message: String,
}

impl ConsolidationPlan {
    pub fn changed(&self) -> bool {
        self.merged + self.pruned + self.imported > 0
    }

    pub fn summary(&self) -> String {
        format!(
            "{scope}: {merged} merged, {pruned} pruned, {imported} imported, {skipped} already known",
            scope = self
                .scope
                .map(|scope| scope.as_str())
                .unwrap_or("unknown"),
            merged = self.merged,
            pruned = self.pruned,
            imported = self.imported,
            skipped = self.skipped_imports,
        )
    }
}

/// Apply the consolidation policy for one scope. Synchronous and index-free:
/// the caller commits the resulting Markdown with [`SnapshotRepo`] and then
/// rebuilds the derived index.
///
/// [`SnapshotRepo`]: crate::snapshot::SnapshotRepo
pub fn consolidate(store: &MarkdownStore, scope: MemoryScope) -> MemoryResult<ConsolidationPlan> {
    store.ensure_layout(scope)?;

    let mut plan = ConsolidationPlan {
        scope: Some(scope),
        ..ConsolidationPlan::default()
    };

    // 1. Ingest durable rules from the read-only source file (if any).
    let import = store.import_external_rules(scope)?;
    plan.imported = import.imported;
    plan.skipped_imports = import.skipped;

    // 2. Merge duplicates within a topic and durability tier.
    let scan = store.scan(&[scope])?;
    let mut groups: HashMap<(Option<String>, MemoryDurability), Vec<LocatedEntry>> = HashMap::new();
    for located in scan.active() {
        if located.entry.scope != scope {
            continue;
        }
        groups
            .entry((located.topic.clone(), located.entry.durability))
            .or_default()
            .push(located.clone());
    }

    for (_, mut entries) in groups {
        entries.sort_by(|left, right| keeper_order(left, right));
        let mut keepers: Vec<LocatedEntry> = Vec::new();
        for candidate in entries {
            let duplicate_of = keepers.iter().find(|keeper| {
                text_similarity(&keeper.entry.text, &candidate.entry.text) >= DUPLICATE_SIMILARITY
            });
            match duplicate_of {
                Some(keeper) => {
                    store.mark_superseded(&candidate.entry.id, &keeper.entry.id)?;
                    plan.merged += 1;
                }
                None => keepers.push(candidate),
            }
        }
    }

    // 3. Prune only excess episodic entries; history of merged entries and all
    //    evergreen facts survive.
    let scan = store.scan(&[scope])?;
    let mut episodic: Vec<&LocatedEntry> = scan
        .active()
        .filter(|located| {
            located.entry.scope == scope
                && located.entry.durability == MemoryDurability::Episodic
                && !located.entry.pinned
        })
        .collect();
    if episodic.len() > MAX_EPISODIC_PER_SCOPE {
        episodic.sort_by(|left, right| left.entry.updated_at.cmp(&right.entry.updated_at));
        let excess = episodic.len() - MAX_EPISODIC_PER_SCOPE;
        for located in episodic.into_iter().take(excess) {
            if store.forget(&located.entry.id)? {
                plan.pruned += 1;
            }
        }
    }

    plan.message = plan.summary();
    info!("memory: consolidation complete ({})", plan.message);
    Ok(plan)
}

fn keeper_order(left: &LocatedEntry, right: &LocatedEntry) -> std::cmp::Ordering {
    right
        .entry
        .pinned
        .cmp(&left.entry.pinned)
        .then_with(|| {
            durability_rank(left.entry.durability).cmp(&durability_rank(right.entry.durability))
        })
        .then_with(|| right.entry.updated_at.cmp(&left.entry.updated_at))
        .then_with(|| left.entry.id.cmp(&right.entry.id))
}

fn durability_rank(durability: MemoryDurability) -> u8 {
    match durability {
        MemoryDurability::Evergreen => 0,
        MemoryDurability::Episodic => 1,
    }
}

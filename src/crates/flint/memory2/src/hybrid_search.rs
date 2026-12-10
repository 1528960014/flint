//! Hybrid retrieval fusion.
//!
//! Keyword (BM25 / LIKE) and semantic candidates are combined with Reciprocal
//! Rank Fusion, then reranked with Maximal Marginal Relevance so near-duplicate
//! memories do not crowd out the rest of the result set. Retrieval stays
//! keyword-only whenever embeddings are disabled or unavailable, and the
//! caller reports why.

use std::collections::{HashMap, HashSet};

use crate::sqlite_index::KeywordHit;
use crate::text::cosine_similarity;
use crate::types::{MemoryEntry, MemoryMatchKind, MemorySearchHit};

#[derive(Debug, Clone)]
pub struct SemanticCandidate {
    pub entry: MemoryEntry,
    pub similarity: f32,
    /// 1-based rank in the semantic result list.
    pub rank: usize,
}

#[derive(Debug, Clone)]
pub struct HybridOptions {
    /// RRF smoothing constant. 60 is the standard value.
    pub rrf_k: f32,
    pub keyword_weight: f32,
    pub semantic_weight: f32,
    /// 1.0 keeps pure relevance; lower values trade relevance for diversity.
    pub mmr_lambda: f32,
    pub limit: usize,
}

impl Default for HybridOptions {
    fn default() -> Self {
        Self {
            rrf_k: 60.0,
            keyword_weight: 1.0,
            semantic_weight: 1.0,
            mmr_lambda: 0.7,
            limit: 10,
        }
    }
}

/// Independent ranked lanes. Priors are applied only to actual lexical/semantic
/// matches; an unrelated evergreen must never be injected on a miss.
pub(crate) struct Ranked<T> {
    pub general: Vec<T>,
    pub rules: Vec<T>,
    pub context: Vec<T>,
}

impl<T> Default for Ranked<T> {
    fn default() -> Self {
        Self {
            general: vec![],
            rules: vec![],
            context: vec![],
        }
    }
}

impl<T> Ranked<T> {
    pub(crate) fn iter(&self) -> impl Iterator<Item = &T> {
        self.general.iter().chain(&self.rules).chain(&self.context)
    }
}

struct Accumulator {
    lane_score: f32,
    entry: MemoryEntry,
    keyword_score: Option<f32>,
    keyword_rank: Option<usize>,
    semantic_similarity: Option<f32>,
    semantic_rank: Option<usize>,
}

/// Fuse both retrieval signals and rerank. `vectors` maps entry ids to the
/// embedding used for the diversity penalty; missing vectors are treated as
/// maximally dissimilar, which never hides a candidate.
pub fn fuse(
    keyword: Vec<KeywordHit>,
    semantic: Vec<SemanticCandidate>,
    vectors: &HashMap<String, Vec<f32>>,
    options: &HybridOptions,
) -> Vec<MemorySearchHit> {
    fuse_ranked(
        Ranked {
            general: keyword,
            ..Ranked::default()
        },
        Ranked {
            general: semantic,
            ..Ranked::default()
        },
        vectors,
        options,
    )
}

pub(crate) fn fuse_ranked(
    keyword: Ranked<KeywordHit>,
    semantic: Ranked<SemanticCandidate>,
    vectors: &HashMap<String, Vec<f32>>,
    options: &HybridOptions,
) -> Vec<MemorySearchHit> {
    if options.limit == 0 {
        return Vec::new();
    }
    let rule_ids: HashSet<_> = keyword
        .rules
        .iter()
        .map(|h| h.entry.id.clone())
        .chain(semantic.rules.iter().map(|h| h.entry.id.clone()))
        .collect();
    let use_rrf = (keyword.iter().next().is_some() && semantic.iter().next().is_some())
        || !keyword.rules.is_empty()
        || !keyword.context.is_empty()
        || !semantic.rules.is_empty()
        || !semantic.context.is_empty();
    let mut candidates: HashMap<String, Accumulator> = HashMap::new();
    let empty = |entry: MemoryEntry| Accumulator {
        entry,
        lane_score: 0.,
        keyword_score: None,
        keyword_rank: None,
        semantic_similarity: None,
        semantic_rank: None,
    };
    // Relative weights, not unconditional pins. The same entry earns evidence
    // from each matching list and is deduplicated before MMR.
    for (lane, weight) in [
        (keyword.general, 1.0),
        (keyword.rules, 0.75),
        (keyword.context, 0.35),
    ] {
        for hit in lane {
            let slot = candidates
                .entry(hit.entry.id.clone())
                .or_insert_with(|| empty(hit.entry));
            slot.keyword_score.get_or_insert(hit.score);
            slot.keyword_rank.get_or_insert(hit.rank);
            slot.lane_score += weight * options.keyword_weight / (options.rrf_k + hit.rank as f32);
        }
    }
    for (lane, weight) in [
        (semantic.general, 1.0),
        (semantic.rules, 0.75),
        (semantic.context, 0.35),
    ] {
        for hit in lane {
            let slot = candidates
                .entry(hit.entry.id.clone())
                .or_insert_with(|| empty(hit.entry));
            slot.semantic_similarity.get_or_insert(hit.similarity);
            slot.semantic_rank.get_or_insert(hit.rank);
            slot.lane_score += weight * options.semantic_weight / (options.rrf_k + hit.rank as f32);
        }
    }
    let mut scored: Vec<(
        MemoryEntry,
        f32,
        MemoryMatchKind,
        Option<usize>,
        Option<usize>,
        Option<f32>,
    )> = candidates
        .into_values()
        .map(|slot| {
            let matched_by = match (slot.keyword_rank, slot.semantic_rank) {
                (Some(_), Some(_)) => MemoryMatchKind::Hybrid,
                (Some(_), None) => MemoryMatchKind::Keyword,
                (None, Some(_)) => MemoryMatchKind::Semantic,
                (None, None) => MemoryMatchKind::Keyword,
            };
            let score = if use_rrf {
                slot.lane_score
            } else if let Some(score) = slot.keyword_score {
                score
            } else {
                let similarity = slot.semantic_similarity.unwrap_or(0.0);
                (similarity + 1.0) / 2.0
            };
            (
                slot.entry,
                score,
                matched_by,
                slot.keyword_rank,
                slot.semantic_rank,
                slot.semantic_similarity,
            )
        })
        .collect();

    scored.sort_by(|left, right| {
        right
            .1
            .partial_cmp(&left.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| right.0.updated_at.cmp(&left.0.updated_at))
            .then_with(|| left.0.id.cmp(&right.0.id))
    });

    let max_score = scored.first().map(|item| item.1).unwrap_or(0.0);
    let mut pool: Vec<(
        MemoryEntry,
        f32,
        MemoryMatchKind,
        Option<usize>,
        Option<usize>,
        Option<f32>,
    )> = scored
        .into_iter()
        .map(
            |(entry, score, kind, keyword_rank, semantic_rank, similarity)| {
                let relevance = if max_score > 0.0 {
                    (score / max_score).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                (
                    entry,
                    relevance,
                    kind,
                    keyword_rank,
                    semantic_rank,
                    similarity,
                )
            },
        )
        .collect();

    let mut selected: Vec<MemorySearchHit> = Vec::new();
    let mut selected_vectors: Vec<&[f32]> = Vec::new();
    let mut needs_rule = !rule_ids.is_empty();
    while !pool.is_empty() && selected.len() < options.limit {
        let mut best_index = 0usize;
        let mut best_value = f32::NEG_INFINITY;
        for (index, (entry, relevance, ..)) in pool.iter().enumerate() {
            // Reserve one slot for the best actually matched hard constraint.
            // Diversity and a crowded general/project lane cannot evict them all.
            if needs_rule && selected.len() + 1 == options.limit && !rule_ids.contains(&entry.id) {
                continue;
            }
            let redundancy = selected_vectors
                .iter()
                .map(|vector| {
                    vectors
                        .get(&entry.id)
                        .map(|candidate| cosine_similarity(candidate, vector))
                        .unwrap_or(0.0)
                })
                .fold(0.0f32, f32::max);
            let value = options.mmr_lambda * relevance - (1.0 - options.mmr_lambda) * redundancy;
            if value > best_value {
                best_value = value;
                best_index = index;
            }
        }
        let (entry, relevance, matched_by, keyword_rank, semantic_rank, similarity) =
            pool.remove(best_index);
        if let Some(vector) = vectors.get(&entry.id) {
            selected_vectors.push(vector);
        }
        needs_rule &= !rule_ids.contains(&entry.id);
        selected.push(MemorySearchHit {
            entry,
            score: relevance,
            matched_by,
            fts_rank: keyword_rank,
            semantic_rank,
            similarity,
        });
    }
    selected
}

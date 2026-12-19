//! Hybrid retrieval fusion.
//!
//! Keyword (BM25 / LIKE) and semantic candidates are combined with Reciprocal
//! Rank Fusion, then reranked with Maximal Marginal Relevance so near-duplicate
//! memories do not crowd out the rest of the result set. Retrieval stays
//! keyword-only whenever embeddings are disabled or unavailable, and the
//! caller reports why.

use std::collections::{BTreeSet, HashMap, HashSet};

use chrono::{DateTime, Utc};

use crate::sqlite_index::KeywordHit;
use crate::text::{cosine_similarity, normalize_whitespace, token_set, token_set_similarity};
use crate::types::{MemoryDurability, MemoryEntry, MemoryMatchKind, MemorySearchHit};

/// Half-life (days) for mild recency decay on non-pinned, non-rule episodic memories.
const EPISODIC_HALF_LIFE_DAYS: f32 = 60.0;
/// Floor multiplier so strong older episodic matches are demoted relative to fresh ones
/// without ever being erased.
const EPISODIC_DECAY_FLOOR: f32 = 0.65;
/// Mild quality penalty applied to ultra-short, untagged, non-pinned noise fragments.
const SHORT_NOISE_MIN_CHARS: usize = 12;
const SHORT_NOISE_PENALTY: f32 = 0.85;
/// Threshold above which lexical near-duplicates incur an extra diversity penalty during MMR.
const LEXICAL_NEAR_DUP_THRESHOLD: f32 = 0.88;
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

    pub(crate) fn retain(&mut self, mut predicate: impl FnMut(&T) -> bool) {
        self.general.retain(|item| predicate(item));
        self.rules.retain(|item| predicate(item));
        self.context.retain(|item| predicate(item));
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
    let reference_now = Utc::now();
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
            let base_score = if use_rrf {
                // Embedding-absence compensation. An entry that matched FTS but has no
                // stored vector yet (a freshly remembered entry before the async
                // prompt embedding or the background backfill reaches it) is not
                // semantically dissimilar — its semantic relevance is unknown, not
                // low. Mirror its keyword rank into the semantic lane as an
                // equivalent, non-punishing baseline so it competes on equal footing
                // with fully indexed entries instead of being pinned to a single
                // RRF lane. Entries that already carry a vector (and therefore a
                // real semantic verdict, even a below-cutoff one) are never boosted.
                match slot.keyword_rank {
                    Some(rank)
                        if slot.semantic_rank.is_none()
                            && !vectors.contains_key(&slot.entry.id) =>
                    {
                        slot.lane_score
                            + options.semantic_weight / (options.rrf_k + rank as f32)
                    }
                    _ => slot.lane_score,
                }
            } else if let Some(score) = slot.keyword_score {
                score
            } else {
                let similarity = slot.semantic_similarity.unwrap_or(0.0);
                (similarity + 1.0) / 2.0
            };
            let is_rule = rule_ids.contains(&slot.entry.id);
            let score = base_score
                * episodic_recency_factor(&slot.entry, is_rule, reference_now)
                * noise_quality_factor(&slot.entry, is_rule);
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
        BTreeSet<String>,
    )> = scored
        .into_iter()
        .map(
            |(entry, score, kind, keyword_rank, semantic_rank, similarity)| {
                let relevance = if max_score > 0.0 {
                    (score / max_score).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                let tokens = token_set(&entry.text);
                (
                    entry,
                    relevance,
                    kind,
                    keyword_rank,
                    semantic_rank,
                    similarity,
                    tokens,
                )
            },
        )
        .collect();

    let mut selected: Vec<MemorySearchHit> = Vec::new();
    let mut selected_sigs: Vec<(Option<&[f32]>, BTreeSet<String>)> = Vec::new();
    let mut needs_rule = !rule_ids.is_empty();
    while !pool.is_empty() && selected.len() < options.limit {
        let mut best_index = 0usize;
        let mut best_value = f32::NEG_INFINITY;
        for (index, (entry, relevance, _, _, _, _, tokens)) in pool.iter().enumerate() {
            // Reserve one slot for the best actually matched hard constraint.
            // Diversity and a crowded general/project lane cannot evict them all.
            if needs_rule && selected.len() + 1 == options.limit && !rule_ids.contains(&entry.id) {
                continue;
            }
            let candidate_vec = vectors.get(&entry.id).map(Vec::as_slice);
            let redundancy = selected_sigs
                .iter()
                .map(|(selected_vec, selected_tokens)| {
                    let vec_sim = match (candidate_vec, selected_vec) {
                        (Some(a), Some(b)) => cosine_similarity(a, b).max(0.0),
                        _ => 0.0,
                    };
                    let lex_sim = token_set_similarity(tokens, selected_tokens);
                    let pair_sim = vec_sim.max(lex_sim);
                    if lex_sim >= LEXICAL_NEAR_DUP_THRESHOLD && !rule_ids.contains(&entry.id) {
                        (pair_sim + 0.15).min(1.0)
                    } else {
                        pair_sim
                    }
                })
                .fold(0.0f32, f32::max);
            let value = options.mmr_lambda * relevance - (1.0 - options.mmr_lambda) * redundancy;
            if value > best_value {
                best_value = value;
                best_index = index;
            }
        }
        let (entry, relevance, matched_by, keyword_rank, semantic_rank, similarity, tokens) =
            pool.remove(best_index);
        let selected_vec = vectors.get(&entry.id).map(Vec::as_slice);
        selected_sigs.push((selected_vec, tokens));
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

/// Exponential recency decay for non-pinned, non-rule episodic entries.
/// Evergreen facts, pinned entries, and hard rules never decay.
fn episodic_recency_factor(entry: &MemoryEntry, is_rule: bool, now: DateTime<Utc>) -> f32 {
    if is_rule || entry.pinned || entry.durability != MemoryDurability::Episodic {
        return 1.0;
    }
    let Some(updated) = entry.updated_at_utc().or_else(|| entry.created_at_utc()) else {
        return 1.0;
    };
    let age_secs = now.signed_duration_since(updated).num_seconds();
    if age_secs <= 0 {
        return 1.0;
    }
    let age_days = (age_secs as f32) / 86_400.0;
    let decay = 0.5f32.powf(age_days / EPISODIC_HALF_LIFE_DAYS);
    EPISODIC_DECAY_FLOOR + (1.0 - EPISODIC_DECAY_FLOOR) * decay
}

/// Mild demotion for ultra-short, untagged, non-pinned noise fragments so they do not
/// outrank substantive memories via BM25 short-document bias.
fn noise_quality_factor(entry: &MemoryEntry, is_rule: bool) -> f32 {
    if is_rule
        || entry.pinned
        || !entry.tags.is_empty()
        || entry.source.as_deref().is_some_and(|s| !s.trim().is_empty())
    {
        return 1.0;
    }
    let normalized = normalize_whitespace(&entry.text);
    if normalized.chars().count() < SHORT_NOISE_MIN_CHARS {
        SHORT_NOISE_PENALTY
    } else {
        1.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::MemoryScope;

    fn make_entry(
        id: &str,
        text: &str,
        durability: MemoryDurability,
        updated_at: &str,
    ) -> MemoryEntry {
        MemoryEntry {
            id: id.to_string(),
            scope: MemoryScope::Global,
            title: id.to_string(),
            text: text.to_string(),
            durability,
            pinned: false,
            tags: Vec::new(),
            source: None,
            created_at: updated_at.to_string(),
            updated_at: updated_at.to_string(),
            superseded_by: None,
            superseded_at: None,
        }
    }

    #[test]
    fn lexical_mmr_deduplicates_near_duplicates_even_without_vectors() {
        let first = make_entry(
            "dup1",
            "All Rust workspace cargo builds must run on gpu05 remote server",
            MemoryDurability::Evergreen,
            "2026-12-16T00:00:00Z",
        );
        let near_dup = make_entry(
            "dup2",
            "All Rust workspace cargo builds must run on gpu05 remote host",
            MemoryDurability::Evergreen,
            "2026-12-16T00:00:00Z",
        );
        let distinct = make_entry(
            "distinct",
            "Flint desktop preview uses pnpm lint and vitest on Linux CI runners",
            MemoryDurability::Evergreen,
            "2026-12-16T00:00:00Z",
        );
        let keyword = vec![
            KeywordHit {
                entry: first.clone(),
                score: 10.0,
                rank: 1,
            },
            KeywordHit {
                entry: near_dup.clone(),
                score: 9.8,
                rank: 2,
            },
            KeywordHit {
                entry: distinct.clone(),
                score: 8.6,
                rank: 3,
            },
        ];
        let hits = fuse(
            keyword,
            Vec::new(),
            &HashMap::new(),
            &HybridOptions {
                limit: 2,
                mmr_lambda: 0.7,
                ..HybridOptions::default()
            },
        );
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].entry.id, "dup1");
        assert_eq!(
            hits[1].entry.id, "distinct",
            "near-duplicate dup2 must yield to distinct fact in keyword-only MMR"
        );
    }

    #[test]
    fn episodic_recency_decay_favors_fresh_observations_but_never_decays_evergreen_or_rules() {
        let now = Utc::now();
        let fresh_ts = now.to_rfc3339();
        let stale_ts = (now - chrono::Duration::days(180)).to_rfc3339();

        let stale_ep = make_entry(
            "stale-ep",
            "Build pipeline observation about caching behavior in daemon rpc",
            MemoryDurability::Episodic,
            &stale_ts,
        );
        let fresh_ep = make_entry(
            "fresh-ep",
            "Fresh debugging observation about caching behavior in kernel engine",
            MemoryDurability::Episodic,
            &fresh_ts,
        );
        let stale_ev = make_entry(
            "stale-ev",
            "Permanent evergreen architecture policy for remote compilation",
            MemoryDurability::Evergreen,
            &stale_ts,
        );

        let f_stale = episodic_recency_factor(&stale_ep, false, now);
        let f_fresh = episodic_recency_factor(&fresh_ep, false, now);
        assert!(f_fresh > f_stale && f_stale >= EPISODIC_DECAY_FLOOR);
        assert_eq!(episodic_recency_factor(&stale_ev, false, now), 1.0);
        assert_eq!(episodic_recency_factor(&stale_ep, true, now), 1.0);

        // With equal lexical scores, fresh episodic entry must outrank stale episodic entry.
        let hits = fuse(
            vec![
                KeywordHit {
                    entry: stale_ep,
                    score: 5.0,
                    rank: 1,
                },
                KeywordHit {
                    entry: fresh_ep,
                    score: 5.0,
                    rank: 2,
                },
            ],
            Vec::new(),
            &HashMap::new(),
            &HybridOptions {
                limit: 2,
                ..HybridOptions::default()
            },
        );
        assert_eq!(hits[0].entry.id, "fresh-ep");
    }

    #[test]
    fn short_untagged_noise_fragment_is_demoted_relative_to_substantive_fact() {
        let noise = make_entry(
            "noise",
            "ok thanks",
            MemoryDurability::Evergreen,
            "2026-12-16T00:00:00Z",
        );
        let mut pinned_short = noise.clone();
        pinned_short.id = "pinned".into();
        pinned_short.pinned = true;
        let substantive = make_entry(
            "real",
            "Use gpu05 for all Rust compilation and verification tasks",
            MemoryDurability::Evergreen,
            "2026-12-16T00:00:00Z",
        );
        assert!(noise_quality_factor(&noise, false) < 1.0);
        assert_eq!(noise_quality_factor(&pinned_short, false), 1.0);
        assert_eq!(noise_quality_factor(&substantive, false), 1.0);

        let hits = fuse(
            vec![
                KeywordHit {
                    entry: noise,
                    score: 5.0,
                    rank: 1,
                },
                KeywordHit {
                    entry: substantive,
                    score: 4.8,
                    rank: 2,
                },
            ],
            Vec::new(),
            &HashMap::new(),
            &HybridOptions {
                limit: 2,
                ..HybridOptions::default()
            },
        );
        assert_eq!(hits[0].entry.id, "real");
    }

    /// Fully indexed old entries carry two RRF lanes; a freshly remembered entry
    /// has no vector yet. The keyword-rank mirror must keep the fresh FTS hit in
    /// the Top 3, and must vanish as soon as the entry owns a vector.
    #[test]
    fn unindexed_fresh_keyword_hit_survives_fusion_against_indexed_entries() {
        let fresh = make_entry(
            "fresh",
            "Flint 内置引擎 5 个核心模式 精简定案",
            MemoryDurability::Evergreen,
            "2026-12-18T00:00:00Z",
        );
        let mut indexed = Vec::new();
        for n in 1..=4 {
            indexed.push(make_entry(
                &format!("old{n}"),
                &format!("hybrid lane filler number {n}"),
                MemoryDurability::Evergreen,
                "2026-01-01T00:00:00Z",
            ));
        }
        let vector_missed = make_entry(
            "vector-missed",
            "has a vector but the semantic lane never ranks it",
            MemoryDurability::Evergreen,
            "2026-01-01T00:00:00Z",
        );
        // Keyword lane: fresh is the best FTS hit, indexed entries follow.
        let keyword = std::iter::once(KeywordHit {
            entry: fresh.clone(),
            score: 9.0,
            rank: 1,
        })
        .chain(
            indexed
                .iter()
                .enumerate()
                .map(|(n, entry)| KeywordHit {
                    entry: entry.clone(),
                    score: 8.0 - n as f32,
                    rank: n + 2,
                }),
        )
        .chain(std::iter::once(KeywordHit {
            entry: vector_missed.clone(),
            score: 6.0,
            rank: 6,
        }))
        .collect::<Vec<_>>();
        // Semantic lane: every indexed entry ranks high; the fresh entry is absent.
        let semantic = indexed
            .iter()
            .enumerate()
            .map(|(n, entry)| SemanticCandidate {
                entry: entry.clone(),
                similarity: 0.9,
                rank: n + 1,
            })
            .collect::<Vec<_>>();
        let vectors = indexed
            .iter()
            .chain(std::iter::once(&vector_missed))
            .map(|entry| (entry.id.clone(), vec![1.0f32, 0.0]))
            .collect::<HashMap<_, _>>();

        let options = HybridOptions {
            limit: 6,
            ..HybridOptions::default()
        };
        let hits = fuse(keyword.clone(), semantic.clone(), &vectors, &options);
        assert!(
            hits.iter().take(3).any(|hit| hit.entry.id == "fresh"),
            "a fresh FTS hit without a vector must stay in the Top 3, got {:?}",
            hits.iter().map(|h| h.entry.id.clone()).collect::<Vec<_>>()
        );

        // Control: the same keyword hit with a stored vector gets no mirror, so
        // the fully indexed hybrid entries keep their lead.
        let mut vectors_with_fresh = vectors.clone();
        vectors_with_fresh.insert("fresh".to_string(), vec![0.0f32, 1.0]);
        let hits = fuse(keyword, semantic, &vectors_with_fresh, &options);
        assert!(
            hits.iter().take(4).all(|hit| hit.entry.id != "fresh"),
            "an entry with a real (missed) semantic verdict must not be compensated, got {:?}",
            hits.iter().map(|h| h.entry.id.clone()).collect::<Vec<_>>()
        );
    }
}

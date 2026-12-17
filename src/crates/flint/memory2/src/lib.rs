//! Flint Memory 2.0 — Markdown-first persistent memory.
//!
//! Markdown files are the only source of truth. The SQLite database is a
//! derived keyword/vector index that can be deleted and rebuilt at any time.
//! Four scopes share one canonical fact format:
//!
//! | Scope | Location | Visibility |
//! |---|---|---|
//! | `global` | `<product_home>/memory/` | every workspace |
//! | `project` | `<workspace>/<hidden_data_directory>/memory/` | one workspace, private |
//! | `assistant` | assistant workspace (`SOUL.md` sibling) | one assistant |
//! | `session` | `<product_home>/memory/sessions/<id>/` | one session |
//!
//! Facts are self-describing Markdown lines and every mutation is an atomic
//! whole-file replacement, so a crash leaves valid Markdown. One host process
//! serializes mutations; cross-process writers are not coordinated. Superseding
//! is soft: the replacement is appended first and the old line is marked
//! `supersededBy`, which keeps history for diffs and rollback.
//!
//! Cloud embeddings are optional and disabled by default. When enabled, only
//! the API key lives in the encrypted credential vault; the JSON settings file
//! never contains it.
//!
//! [`maintenance`] exposes host-independent, one-shot background operations.
//! See `WIRING.md` for the host scheduling and cursor contract.
//!
//! [`MemoryEngine`] is the host-facing facade. [`mcp_tools`] adapter exposes
//! `memory_search`, `memory_remember`, and `memory_forget`.

pub mod consolidation;
pub mod embedding;
pub mod engine;
pub mod error;
pub mod hybrid_search;
pub mod maintenance;
pub mod markdown_store;
pub mod mcp_tools;
pub mod snapshot;
pub mod sqlite_index;
pub mod text;
pub mod types;
mod vault;

#[cfg(test)]
mod room_isolation_tests;
#[cfg(test)]
mod tests;

pub use consolidation::{consolidate, ConsolidationPlan};
pub use embedding::{
    embed_entries, provider_fingerprint, EmbeddingProvider, HashEmbeddingProvider,
    OpenAiEmbeddingClient,
};
pub use engine::{
    build_memory2_prompt_context, build_memory2_prompt_context_with_policy, open_for_view,
    InMemorySecretStore, MemoryEngine, MemoryReadSnapshot, MemorySecretStore, NearDuplicateHint,
    VaultSecretStore, CLOUD_EMBEDDING_SECRET_NAME,
};
pub use error::{MemoryError, MemoryResult};
pub use hybrid_search::{fuse, HybridOptions, SemanticCandidate};
pub use markdown_store::{ImportOutcome, LocatedEntry, MarkdownStore, MemoryScan};
pub use mcp_tools::{
    handle_tool_call, tool_specs, MemoryToolSpec, TOOL_MEMORY_FORGET, TOOL_MEMORY_REMEMBER,
    TOOL_MEMORY_SEARCH,
};
pub use snapshot::SnapshotRepo;
pub use sqlite_index::{KeywordHit, SqliteIndex, StoredVector};
pub use text::{mask_secret, normalize_text, sha256_hex, text_similarity, tokenize};
pub use types::*;

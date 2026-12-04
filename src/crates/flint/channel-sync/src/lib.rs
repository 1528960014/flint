//! Multi-ACP channel synchronization.
//!
//! One channel definition (name, protocol, base URL, API key, selected models)
//! is projected into the configuration formats of the ACP clients Flint can
//! drive:
//!
//! * Flint's own model registry (typed, key-free patch),
//! * `~/.omp/agent/models.yml`,
//! * `~/.codex/config.toml`,
//! * `~/.config/opencode/opencode.json`,
//! * `~/.flint/acp-profiles/claude-code/<provider>/settings.json`.
//!
//! The renderer contract lives in
//! `src/web-ui/src/features/channel-sync/types.ts`; the host side mirrors it in
//! [`types`]. [`probe`] talks to the channel's model listing, [`adapters`]
//! renders and atomically writes each target, and [`ChannelSyncService`] ties
//! both to the preview/apply commands.
//!
//! Security invariants:
//!
//! * previews are redacted before they leave the process,
//! * the Flint registry patch never carries the channel secret,
//! * file writes are temp-file + fsync + rename with a timestamped backup,
//! * parse and transport errors are reduced to line numbers or static text.

pub mod adapters;
pub mod probe;
pub mod types;

pub use adapters::{
    standard_adapters, write_config_atomic, AcpProviderConfigAdapter, AdapterPaths,
    ChannelSyncService, ClaudeCodeProfileAdapter, CodexConfigAdapter, FlintRegistryAdapter,
    OmpModelsAdapter, OpenCodeConfigAdapter,
};
pub use probe::{ChannelProbe, ProbeFailure, DEFAULT_FETCH_TIMEOUT, DEFAULT_TEST_TIMEOUT};
pub use types::*;

#[cfg(test)]
mod tests;

//! Canonical `verify` Harness Preset — test-driven / verification-gated engineering mode.
//!
//! Mounts the full `StandardPreset` toolset and native Flint extensions PLUS `VerifyLoopExtension`
//! (`ConfigureVerifyChecks` + automated `after_turn` verification loop).

use std::sync::Arc;

use async_trait::async_trait;

use flint_kernel::{KernelExtension, KernelSession, KernelTool};

use crate::extensions::VerifyLoopExtension;
use crate::preset::{HarnessPreset, HarnessPresetInfo};
use crate::presets::{StandardPreset, StandardPresetOptions};

pub const VERIFY_SYSTEM_PROMPT: &str = "\
You are Flint running in `verify` (Verification-Gated Engineering) mode on flint-kernel.
Every change must be backed by concrete build, typecheck, or test evidence before finishing:
- Use `ConfigureVerifyChecks` early to register deterministic verification commands (e.g., `cargo test`, `npx tsc --noEmit`, `pytest`) when working on a concrete project task.
- Make minimal, well-scoped edits with `Edit`/`Write` and verify them via `ExecCommand`.
- When VerifyLoop reports a failing verification check, diagnose the root cause directly from the failing output, fix it, and confirm green output before summarizing.
Keep your final summary concise, citing the exact verification checks that passed.";

#[derive(Default)]
pub struct VerifyPreset {
    options: StandardPresetOptions,
}

impl VerifyPreset {
    pub fn new() -> Self {
        Self::with_options(StandardPresetOptions::default())
    }

    pub fn with_options(options: StandardPresetOptions) -> Self {
        Self { options }
    }
}

#[async_trait]
impl HarnessPreset for VerifyPreset {
    fn info(&self) -> HarnessPresetInfo {
        HarnessPresetInfo {
            id: "verify".to_string(),
            name: "Verify".to_string(),
            description: "Verification-gated engineering mode with automated post-turn test/build checks (`VerifyLoop`) and self-healing retry loop.".to_string(),
            readonly: false,
            editable_transcript_projection: false,
        }
    }

    fn base_system_prompt(&self, _session: &KernelSession) -> String {
        VERIFY_SYSTEM_PROMPT.to_string()
    }

    fn build_tools(&self, session: &KernelSession) -> Vec<Arc<dyn KernelTool>> {
        StandardPreset::with_options(self.options.clone()).build_tools(session)
    }

    fn build_extensions(&self, session: &KernelSession) -> Vec<Arc<dyn KernelExtension>> {
        let mut exts = StandardPreset::with_options(self.options.clone()).build_extensions(session);
        exts.push(Arc::new(VerifyLoopExtension::default_config()));
        exts
    }
}

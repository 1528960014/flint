//! Managed open-source fingerprint Chromium (`adryfish/fingerprint-chromium`)
//! domain types, CLI flag builder, and local profile/manifest persistence.
//!
//! This module stays intentionally zero-dependency with respect to legacy
//! `agentic::*` internals and optional network/archive crates so it compiles
//! under `--no-default-features` and can be shared across desktop/CLI hosts.

pub mod flags;
pub mod store;
pub mod types;

pub use flags::{
    build_chromium_launch_args, build_fingerprint_flags, build_slipwing_browser_env,
    generate_random_seed, host_default_platform, sanitize_disable_spoofing,
    VALID_BRANDS, VALID_DISABLE_SPOOFING_ITEMS, VALID_PLATFORMS,
};
pub use store::{
    load_active_manifest, remove_active_manifest, resolve_effective_executable,
    resolve_effective_executable_with_bundled, resolve_profile_user_data_dir,
    resolve_profiles_root, resolve_runtime_root, sanitize_profile_id, save_active_manifest,
    FingerprintProfileStore,
};
pub use types::{
    FingerprintBrowserDownloadProgress, FingerprintBrowserStatus, FingerprintProfile,
    FingerprintProfileUpsert, KernelManifest, KernelSource, LaunchMode, RunningBrowserInstance,
    DEFAULT_FINGERPRINT_BRAND, DEFAULT_FINGERPRINT_PROFILE_ID,
};

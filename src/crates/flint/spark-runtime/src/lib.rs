//! Flint Spark pure runtime kernel.
//!
//! Zero dependencies on OpenBitFun base crates. Owns:
//! - Spark manifest, permissions, chrome, surface declarations, and entity types
//! - File-backed Spark storage, atomic JSON persistence, drafts, and version snapshots
//! - Built-in Spark assets (including `ppt-live`) and idempotent seeding
//! - HTML/ESM/Bridge compiler & CSP generator (compatible with existing Sparks on disk)
//! - Sandboxed host primitives (`fs.*`, `shell.*`, `os.*`, `net.*`) and JS Worker pool
//! - AI / Agent bridge contracts, bounded context snapshots, and rate limiting
//! - Per-Spark SQLite database (`spark_db`), micro-snapshots, `.spark` bundles, and Flint Bus auth

pub mod agent_bridge;
pub mod agent_context;
pub mod ai_bridge;
pub mod bridge_builder;
pub mod builtin;
pub mod builtin_io;
pub mod builtin_spec;
pub mod bundle;
pub mod chrome;
pub mod compiler;
pub mod customization;
pub mod draft;
pub mod exporter;
pub mod flint_bus;
pub mod host_dispatch;
pub mod host_routing;
pub mod json_file;
pub mod lifecycle;
pub mod manager;
pub mod model;
pub mod permission_policy;
pub mod ports;
pub mod process;
pub mod rate_limit;
pub mod runtime;
pub mod runtime_facade;
pub mod scheduler;
pub mod snapshots;
pub mod spark_db;
pub mod storage;
pub mod storage_layout;
pub mod types;
pub mod web_surface;
pub mod worker;
pub mod worker_pool;
pub mod worker_spec;

pub use builtin::{seed_builtin_sparks, BuiltinSparkBundle, BUILTIN_SPARKS};
pub use bundle::{
    SparkBundleError, SparkBundleExportRequest, SparkBundleExportResult, SparkBundleExporter,
    SparkBundleImporter, SparkBundleIssue, SparkBundleIssueCode, SparkBundleLimits,
    SparkImportFile, SparkImportResult, SparkImportReview, SparkPermissionReview,
};
pub use chrome::{SparkChrome, SparkChromeAction, SparkTitlebar};
pub use compiler::{
    compile, compile_market_with_request, compile_with_request, SparkCompileRequest,
};
pub use customization::{
    SparkAvailableBuiltinUpdate, SparkCustomizationBaseline, SparkCustomizationMetadata,
    SparkCustomizationOrigin, SparkCustomizationOriginKind, SparkDeclinedBuiltinUpdate,
    SparkPermissionDiff,
};
pub use draft::{SparkDraft, SparkDraftManifest};
pub use exporter::{
    build_export_check_result, export_runtime_label, ExportCheckResult, ExportOptions,
    ExportResult, ExportTarget,
};
pub use flint_bus::{
    required_capability_for_bus_method, FlintBusAuthorizer, FlintBusCapability, FlintBusError,
    FlintBusGrant, FlintBusPermissionChecker,
};
pub use host_dispatch::{
    dispatch_host, is_host_primitive, SparkHostDispatchError, SparkHostDispatchErrorKind,
    SparkHostDispatchResult,
};
pub use lifecycle::{
    build_worker_revision, should_stop_worker_for_runtime_update, spark_runtime_event_payload,
    SparkCreateInput, SparkUpdatePatch,
};
pub use manager::{initialize_global_spark_manager, try_get_global_spark_manager, SparkManager};
pub use model::{
    AgentPermissions, AiPermissions, EsmDep, FsPermissions, HostPermissions, NetPermissions,
    NodePermissions, NotificationPermissions, NpmDep, PathScope, ShellPermissions, Spark,
    SparkAgentToolSpec, SparkAiContext, SparkCommandSpec, SparkI18n, SparkLocaleStrings, SparkMeta,
    SparkPermissions, SparkRuntimeProfile, SparkRuntimeState, SparkSource, SparkSurfaceKind,
    SparkSurfaceManifest,
};
pub use permission_policy::{
    resolve_policy, resolve_policy_with_request, SparkPermissionPolicyRequest,
};
pub use ports::{SparkPortError, SparkPortErrorKind, SparkPortResult};
pub use runtime::{detect_runtime, DetectedRuntime, RuntimeKind};
pub use scheduler::{
    validate_schedule_id, validate_schedule_method, SparkScheduleFile, SparkScheduleJob,
    SparkScheduleStatus, SparkScheduleStore, SparkScheduleTrigger, MAX_SCHEDULES_PER_SPARK,
    MIN_SCHEDULE_INTERVAL_SECS, SPARK_SCHEDULE_FILE_NAME,
};
pub use snapshots::{
    SparkRollbackResult, SparkSnapshotError, SparkSnapshotFile, SparkSnapshotIndex,
    SparkSnapshotLimits, SparkSnapshotStore, SparkSnapshotSummary, SparkSnapshotVersion,
};
pub use spark_db::{SparkDbError, SparkDbLimits, SparkDbManager, SparkQueryResult, SparkSqlValue};
pub use storage::{SparkStorage, SparkStorageError, SparkStorageErrorKind, SparkStorageResult};
pub use storage_layout::{SparkImportBundleWriteRequest, SparkImportLayout, SparkStorageLayout};
pub use types::{
    now_ms, validate_metadata_key, validate_spark_id, validate_spark_name, validate_spark_version,
    SparkManifest, SparkMetadataValue, SparkPermission, MAX_SPARK_DESCRIPTION_CHARS,
    MAX_SPARK_FILES, MAX_SPARK_FILE_BYTES, MAX_SPARK_ICON_BYTES, MAX_SPARK_PATH_BYTES,
    MAX_SPARK_TOTAL_BYTES, SPARK_BUNDLE_FORMAT_VERSION, SPARK_BUNDLE_KIND,
};
pub use web_surface::{
    set_spark_agent_tool_host, try_get_spark_agent_tool_host, SparkAgentToolFuture,
    SparkAgentToolHost,
};
pub use worker::{
    JsWorker as SparkWorker, SharedSparkWorkerEventSink, SparkWorkerEvent, SparkWorkerEventFuture,
    SparkWorkerEventSink,
};
pub use worker_pool::{
    InstallResult, JsWorkerPool as SparkWorkerPool, SparkWorkerPoolError, SparkWorkerPoolErrorKind,
    SparkWorkerPoolResult,
};

#[derive(Debug, thiserror::Error)]
pub enum SparkRuntimeError {
    #[error(transparent)]
    Database(#[from] SparkDbError),

    #[error(transparent)]
    Snapshot(#[from] SparkSnapshotError),

    #[error(transparent)]
    Bundle(#[from] SparkBundleError),

    #[error(transparent)]
    Bus(#[from] FlintBusError),

    #[error(transparent)]
    Port(#[from] SparkPortError),

    #[error(transparent)]
    Storage(#[from] SparkStorageError),
}

#[cfg(test)]
mod tests;

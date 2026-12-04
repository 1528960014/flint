//! M13 Spark runtime backend.
//!
//! Platform-agnostic building blocks for Sparks: manifest/permission contracts,
//! a per-Spark SQLite database, source micro-version snapshots, `.spark` bundle
//! export/import, and Flint bus capability checks. Host adapters own Tauri
//! commands, path resolution, and turn execution; this module owns validation
//! and filesystem safety.

pub mod bundle;
pub mod flint_bus;
pub mod snapshots;
pub mod spark_db;
pub mod types;

pub use bundle::{
    SparkBundleError, SparkBundleExportRequest, SparkBundleExportResult, SparkBundleExporter,
    SparkBundleImporter, SparkBundleIssue, SparkBundleIssueCode, SparkBundleLimits,
    SparkImportFile, SparkImportResult, SparkImportReview, SparkPermissionReview,
};
pub use flint_bus::{FlintBusCapability, FlintBusError, FlintBusGrant, FlintBusPermissionChecker};
pub use snapshots::{
    SparkRollbackResult, SparkSnapshotError, SparkSnapshotFile, SparkSnapshotIndex,
    SparkSnapshotLimits, SparkSnapshotStore, SparkSnapshotSummary, SparkSnapshotVersion,
};
pub use spark_db::{SparkDbError, SparkDbLimits, SparkDbManager, SparkQueryResult, SparkSqlValue};
pub use types::{
    now_ms, validate_metadata_key, validate_spark_id, validate_spark_name, validate_spark_version,
    SparkManifest, SparkMetadataValue, SparkPermission, MAX_SPARK_DESCRIPTION_CHARS,
    MAX_SPARK_FILES, MAX_SPARK_FILE_BYTES, MAX_SPARK_ICON_BYTES, MAX_SPARK_PATH_BYTES,
    MAX_SPARK_TOTAL_BYTES, SPARK_BUNDLE_FORMAT_VERSION, SPARK_BUNDLE_KIND,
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
}

#[cfg(test)]
mod tests;

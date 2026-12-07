//! Spark runtime/storage ports for future owner migration.
//!
//! These traits intentionally describe IO/runtime boundaries without providing
//! implementations. Core keeps the current PathManager, process, and storage
//! execution until equivalence tests cover a concrete adapter.

pub use crate::runtime_facade::SparkRuntimeFacade;

use crate::customization::SparkCustomizationMetadata;
use crate::runtime::DetectedRuntime;
use crate::storage_layout::SparkImportBundleWriteRequest;
use crate::model::{Spark, SparkMeta, SparkPermissions, SparkSource, NpmDep};
use crate::worker_spec::InstallResult;
use serde::{Deserialize, Serialize};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;

pub type SparkPortFuture<'a, T> = Pin<Box<dyn Future<Output = SparkPortResult<T>> + Send + 'a>>;
pub type SparkPortResult<T> = Result<T, SparkPortError>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SparkPortErrorKind {
    NotFound,
    InvalidInput,
    Deserialization,
    PermissionDenied,
    RuntimeUnavailable,
    Io,
    Backend,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkPortError {
    pub kind: SparkPortErrorKind,
    pub message: String,
}

impl SparkPortError {
    pub fn new(kind: SparkPortErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for SparkPortError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}: {}", self.kind, self.message)
    }
}

impl std::error::Error for SparkPortError {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkInstallDepsRequest {
    pub app_id: String,
    #[serde(default)]
    pub dependencies: Vec<NpmDep>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SparkImportFromPathRequest {
    pub source_path: PathBuf,
    pub app_id: String,
    pub appearance_mode: String,
    pub workspace_root: Option<PathBuf>,
    pub imported_at: i64,
    pub recompiled_at: i64,
}

pub trait SparkStoragePort: Send + Sync {
    fn list_app_ids(&self) -> SparkPortFuture<'_, Vec<String>>;
    fn load(&self, app_id: String) -> SparkPortFuture<'_, Spark>;
    fn load_meta(&self, app_id: String) -> SparkPortFuture<'_, SparkMeta>;
    fn load_source(&self, app_id: String) -> SparkPortFuture<'_, SparkSource>;
    fn save(&self, app: Spark) -> SparkPortFuture<'_, ()>;
    fn save_version(&self, app_id: String, version: u32, app: Spark)
        -> SparkPortFuture<'_, ()>;
    fn load_app_storage(&self, app_id: String) -> SparkPortFuture<'_, serde_json::Value>;
    fn save_app_storage(
        &self,
        app_id: String,
        key: String,
        value: serde_json::Value,
    ) -> SparkPortFuture<'_, ()>;
    fn load_draft_app(&self, app_id: String, draft_id: String) -> SparkPortFuture<'_, Spark>;
    fn load_draft_manifest(
        &self,
        app_id: String,
        draft_id: String,
    ) -> SparkPortFuture<'_, serde_json::Value>;
    fn save_draft(
        &self,
        app_id: String,
        draft_id: String,
        app: Spark,
        manifest: serde_json::Value,
    ) -> SparkPortFuture<'_, ()>;
    fn delete_draft(&self, app_id: String, draft_id: String) -> SparkPortFuture<'_, ()>;
    fn load_customization_metadata(
        &self,
        app_id: String,
    ) -> SparkPortFuture<'_, Option<SparkCustomizationMetadata>>;
    fn save_customization_metadata(
        &self,
        app_id: String,
        metadata: SparkCustomizationMetadata,
    ) -> SparkPortFuture<'_, ()>;
    fn delete(&self, app_id: String) -> SparkPortFuture<'_, ()>;
    fn list_versions(&self, app_id: String) -> SparkPortFuture<'_, Vec<u32>>;
    fn load_version(&self, app_id: String, version: u32) -> SparkPortFuture<'_, Spark>;
}

pub trait SparkRuntimePort: Send + Sync {
    fn detect_runtime(&self) -> SparkPortFuture<'_, Option<DetectedRuntime>>;
    fn install_deps(
        &self,
        request: SparkInstallDepsRequest,
    ) -> SparkPortFuture<'_, InstallResult>;
}

pub trait MiniAppImportPort: Send + Sync {
    fn read_import_meta_json(&self, source_path: PathBuf) -> SparkPortFuture<'_, String>;
    fn write_import_bundle(
        &self,
        request: SparkImportBundleWriteRequest,
    ) -> SparkPortFuture<'_, ()>;
}

pub trait SparkCompilePort: Send + Sync {
    fn compile_app(
        &self,
        app_id: String,
        source: SparkSource,
        permissions: SparkPermissions,
        appearance_mode: String,
        workspace_root: Option<PathBuf>,
    ) -> SparkPortFuture<'_, String>;
}

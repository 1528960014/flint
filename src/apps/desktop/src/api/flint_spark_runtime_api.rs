//! Desktop Tauri commands for M13 Sparks 2.0 Runtime (`spark.db`, micro-version
//! snapshots, `.spark` bundle export/import-review/install, and Flint Bus auth).

use std::collections::{BTreeMap, HashMap};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};

use openbitfun_core::flint_spark_runtime::{
    validate_spark_id, FlintBusCapability, FlintBusGrant, FlintBusPermissionChecker,
    SparkBundleExportRequest, SparkBundleExportResult, SparkBundleExporter, SparkBundleImporter,
    SparkDbManager, SparkImportResult, SparkImportReview, SparkManifest, SparkMetadataValue,
    SparkPermission, SparkQueryResult, SparkRollbackResult, SparkSnapshotStore,
    SparkSnapshotSummary, SparkSnapshotVersion, SparkSqlValue,
};
use openbitfun_product_domains::miniapp::compiler::{
    compile_market_with_request, MiniAppCompileRequest,
};
use openbitfun_product_domains::miniapp::types::{
    MiniAppMeta, MiniAppPermissions, MiniAppRuntimeProfile, NodePermissions,
};
use openbitfun_services_integrations::miniapp::storage::MiniAppStorage;
use serde::{Deserialize, Serialize};
use tauri::State;

/// Server-owned registry of inspected `.spark` import reviews.
/// The webview receives an opaque `reviewId` and cannot forge the reviewed
/// manifest, archive digest, or file set.
#[derive(Debug, Default)]
pub struct SparkBundleReviewRegistry {
    sparks_root: PathBuf,
    reviews: Mutex<HashMap<String, SparkImportReview>>,
}

impl SparkBundleReviewRegistry {
    pub fn new(sparks_root: PathBuf) -> Self {
        Self {
            sparks_root,
            reviews: Mutex::new(HashMap::new()),
        }
    }

    pub fn sparks_root(&self) -> &PathBuf {
        &self.sparks_root
    }

    fn insert(&self, review: SparkImportReview) -> Result<String, String> {
        let id = uuid::Uuid::new_v4().to_string();
        let mut guard = self
            .reviews
            .lock()
            .map_err(|_| "spark review registry lock poisoned".to_string())?;
        // Keep bounded memory if many archives are inspected without installing.
        if guard.len() >= 64 {
            guard.clear();
        }
        guard.insert(id.clone(), review);
        Ok(id)
    }

    fn take(&self, review_id: &str) -> Result<SparkImportReview, String> {
        let mut guard = self
            .reviews
            .lock()
            .map_err(|_| "spark review registry lock poisoned".to_string())?;
        guard
            .remove(review_id)
            .ok_or_else(|| format!("spark import review not found or expired: {review_id}"))
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkDbExecuteRequest {
    pub spark_id: String,
    pub sql: String,
    #[serde(default)]
    pub params: Vec<SparkSqlValue>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkDbQueryRequest {
    pub spark_id: String,
    pub sql: String,
    #[serde(default)]
    pub params: Vec<SparkSqlValue>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkSnapshotListRequest {
    pub spark_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkSnapshotCaptureRequest {
    pub spark_id: String,
    pub reason: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkSnapshotRollbackRequest {
    pub spark_id: String,
    pub version_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkBundleExportCommandRequest {
    pub spark_id: String,
    pub archive_path: String,
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    pub entry: String,
    #[serde(default)]
    pub permissions: Vec<SparkPermission>,
    #[serde(default)]
    pub metadata: BTreeMap<String, SparkMetadataValue>,
    #[serde(default)]
    pub source_revision: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkBundleInspectRequest {
    pub archive_path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkBundleInspectResponse {
    pub review_id: String,
    pub review: SparkImportReview,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkBundleImportRequest {
    pub review_id: String,
    #[serde(default)]
    pub approved: Vec<SparkPermission>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkFlintBusAuthorizeRequest {
    pub spark_id: String,
    pub capability: FlintBusCapability,
}

fn load_spark_permissions(
    sparks_root: &std::path::Path,
    spark_id: &str,
) -> Result<FlintBusPermissionChecker, String> {
    if !validate_spark_id(spark_id) {
        return Err(format!("invalid spark id: {spark_id}"));
    }
    let manifest_path = sparks_root.join(spark_id).join("manifest.json");
    let raw = std::fs::read_to_string(&manifest_path).map_err(|error| {
        format!(
            "spark manifest is unavailable for {spark_id} at {}: {error}",
            manifest_path.display()
        )
    })?;
    let manifest: SparkManifest = serde_json::from_str(&raw)
        .map_err(|error| format!("invalid spark manifest for {spark_id}: {error}"))?;
    Ok(FlintBusPermissionChecker::from_permissions(
        &manifest.permissions,
    ))
}

#[tauri::command]
pub async fn spark_db_execute(
    reviews: State<'_, Arc<SparkBundleReviewRegistry>>,
    db: State<'_, Arc<SparkDbManager>>,
    request: SparkDbExecuteRequest,
) -> Result<usize, String> {
    let sparks_root = reviews.sparks_root().clone();
    let db = Arc::clone(db.inner());
    tokio::task::spawn_blocking(move || {
        let checker = load_spark_permissions(&sparks_root, &request.spark_id)?;
        if !checker.has_permission(SparkPermission::Db) {
            return Err(format!(
                "spark {} does not declare required permission `db`",
                request.spark_id
            ));
        }
        db.execute(&request.spark_id, &request.sql, &request.params)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn spark_db_query(
    reviews: State<'_, Arc<SparkBundleReviewRegistry>>,
    db: State<'_, Arc<SparkDbManager>>,
    request: SparkDbQueryRequest,
) -> Result<SparkQueryResult, String> {
    let sparks_root = reviews.sparks_root().clone();
    let db = Arc::clone(db.inner());
    tokio::task::spawn_blocking(move || {
        let checker = load_spark_permissions(&sparks_root, &request.spark_id)?;
        if !checker.has_permission(SparkPermission::Db) {
            return Err(format!(
                "spark {} does not declare required permission `db`",
                request.spark_id
            ));
        }
        db.query(&request.spark_id, &request.sql, &request.params)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn spark_snapshot_list(
    store: State<'_, Arc<SparkSnapshotStore>>,
    request: SparkSnapshotListRequest,
) -> Result<Vec<SparkSnapshotSummary>, String> {
    let store = Arc::clone(store.inner());
    tokio::task::spawn_blocking(move || store.list(&request.spark_id))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn spark_snapshot_capture(
    reviews: State<'_, Arc<SparkBundleReviewRegistry>>,
    store: State<'_, Arc<SparkSnapshotStore>>,
    request: SparkSnapshotCaptureRequest,
) -> Result<SparkSnapshotVersion, String> {
    if !validate_spark_id(&request.spark_id) {
        return Err(format!("invalid spark id: {}", request.spark_id));
    }
    let source_dir = reviews.sparks_root().join(&request.spark_id);
    let store = Arc::clone(store.inner());
    tokio::task::spawn_blocking(move || {
        store.capture(&request.spark_id, &source_dir, &request.reason)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn spark_snapshot_rollback(
    reviews: State<'_, Arc<SparkBundleReviewRegistry>>,
    store: State<'_, Arc<SparkSnapshotStore>>,
    request: SparkSnapshotRollbackRequest,
) -> Result<SparkRollbackResult, String> {
    if !validate_spark_id(&request.spark_id) {
        return Err(format!("invalid spark id: {}", request.spark_id));
    }
    let source_dir = reviews.sparks_root().join(&request.spark_id);
    let store = Arc::clone(store.inner());
    tokio::task::spawn_blocking(move || {
        store.rollback(&request.spark_id, &request.version_id, &source_dir)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

fn spark_archive_path(path: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(path);
    if !path.is_absolute()
        || path
            .components()
            .any(|component| component == Component::ParentDir)
        || !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("spark"))
    {
        return Err("Choose an absolute .spark file path without parent traversal".into());
    }
    Ok(path)
}

fn inspect_library_bundle(path: &Path) -> Result<SparkImportReview, String> {
    let review = SparkBundleImporter::default()
        .inspect(path)
        .map_err(|error| error.to_string())?;
    if review.manifest.entry != "source/index.html"
        || !["meta.json", "source/index.html"].iter().all(|required| {
            review
                .files
                .iter()
                .any(|file| file.path == *required && file.bytes > 0)
        })
    {
        return Err("This .spark bundle cannot open in the Sparks Library: it needs meta.json and the source/index.html entry from a Flint Spark export".into());
    }
    Ok(review)
}

async fn install_library_bundle(
    root: &Path,
    review: SparkImportReview,
    approved: &[SparkPermission],
) -> Result<SparkImportResult, String> {
    let root = root.to_owned();
    let approved = approved.to_vec();
    let (root, staging, mut result, manifest) = tokio::task::spawn_blocking(move || {
        std::fs::create_dir_all(&root).map_err(|error| error.to_string())?;
        let root = root.canonicalize().map_err(|error| error.to_string())?;
        let staging = tempfile::Builder::new()
            .prefix(".spark-library-")
            .tempdir_in(&root)
            .map_err(|error| error.to_string())?;
        let staged_app = staging.path().join(&review.manifest.id);
        let result = SparkBundleImporter::default()
            .import(&review, &staged_app, &approved)
            .map_err(|error| error.to_string())?;
        Ok::<_, String>((root, staging, result, review.manifest))
    })
    .await
    .map_err(|error| error.to_string())??;
    let destination = root.join(&manifest.id);
    let staged_app = staging.path().join(&manifest.id);
    let meta_path = staged_app.join("meta.json");
    let mut meta: MiniAppMeta = serde_json::from_slice(
        &tokio::fs::read(&meta_path)
            .await
            .map_err(|error| error.to_string())?,
    )
    .map_err(|error| format!("Invalid Sparks Library metadata: {error}"))?;
    if meta.id != manifest.id {
        return Err("Sparks Library metadata and bundle manifest have different IDs".into());
    }
    // The reviewed manifest, not archived legacy metadata, bounds host grants.
    let permissions = meta.permissions;
    let declared = &manifest.permissions;
    meta.permissions = MiniAppPermissions {
        fs: permissions
            .fs
            .filter(|_| declared.contains(&SparkPermission::Fs)),
        shell: permissions
            .shell
            .filter(|_| declared.contains(&SparkPermission::Shell)),
        net: permissions
            .net
            .filter(|_| declared.contains(&SparkPermission::Net)),
        node: Some(NodePermissions::default()),
        ..Default::default()
    };
    meta.runtime_profile = MiniAppRuntimeProfile::MarketStrict;
    let storage = MiniAppStorage::new(staging.path().to_owned());
    let source = storage
        .load_source_only(&meta.id)
        .await
        .map_err(|error| error.to_string())?;
    let request = MiniAppCompileRequest::from_paths(&meta.id, &destination, None, "dark");
    let html =
        compile_market_with_request(&source, &meta.permissions, &request).map_err(|error| {
            format!("This .spark bundle is not supported by the isolated runtime: {error}")
        })?;
    tokio::fs::write(staged_app.join("compiled.html"), html)
        .await
        .map_err(|error| error.to_string())?;
    tokio::fs::write(
        meta_path,
        serde_json::to_vec(&meta).map_err(|error| error.to_string())?,
    )
    .await
    .map_err(|error| error.to_string())?;
    if destination.symlink_metadata().is_ok() {
        return Err(format!("A Spark named '{}' is already installed", meta.id));
    }
    std::fs::rename(staged_app, &destination).map_err(|error| error.to_string())?;
    result.install_path = destination.to_string_lossy().into_owned();
    Ok(result)
}

#[tauri::command]
pub async fn spark_bundle_export(
    reviews: State<'_, Arc<SparkBundleReviewRegistry>>,
    request: SparkBundleExportCommandRequest,
) -> Result<SparkBundleExportResult, String> {
    if !validate_spark_id(&request.spark_id) {
        return Err(format!("invalid spark id: {}", request.spark_id));
    }
    let source_dir = reviews.sparks_root().join(&request.spark_id);
    let root = reviews
        .sparks_root()
        .canonicalize()
        .map_err(|error| error.to_string())?;
    let canonical = source_dir
        .canonicalize()
        .map_err(|error| error.to_string())?;
    if canonical != root.join(&request.spark_id) {
        return Err(
            "Spark export source must be a direct child of the managed Sparks directory".into(),
        );
    }
    let core_request = SparkBundleExportRequest {
        spark_id: request.spark_id,
        source_dir,
        archive_path: spark_archive_path(&request.archive_path)?,
        name: request.name,
        version: request.version,
        description: request.description,
        icon: request.icon,
        entry: request.entry,
        permissions: request.permissions,
        metadata: request.metadata,
        source_revision: request.source_revision,
    };
    tokio::task::spawn_blocking(move || SparkBundleExporter::default().export(&core_request))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn spark_bundle_inspect(
    reviews: State<'_, Arc<SparkBundleReviewRegistry>>,
    request: SparkBundleInspectRequest,
) -> Result<SparkBundleInspectResponse, String> {
    let reviews = Arc::clone(reviews.inner());
    tokio::task::spawn_blocking(move || {
        let review = inspect_library_bundle(&spark_archive_path(&request.archive_path)?)?;
        let review_id = reviews.insert(review.clone())?;
        Ok(SparkBundleInspectResponse { review_id, review })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn spark_bundle_import(
    reviews: State<'_, Arc<SparkBundleReviewRegistry>>,
    request: SparkBundleImportRequest,
) -> Result<SparkImportResult, String> {
    let review = reviews.take(&request.review_id)?;
    install_library_bundle(reviews.sparks_root(), review, &request.approved).await
}

#[tauri::command]
pub async fn spark_flint_bus_authorize(
    reviews: State<'_, Arc<SparkBundleReviewRegistry>>,
    request: SparkFlintBusAuthorizeRequest,
) -> Result<FlintBusGrant, String> {
    let sparks_root = reviews.sparks_root().clone();
    tokio::task::spawn_blocking(move || {
        let checker = load_spark_permissions(&sparks_root, &request.spark_id)?;
        checker
            .check(request.capability)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
#[path = "flint_spark_runtime_api_tests.rs"]
mod tests;

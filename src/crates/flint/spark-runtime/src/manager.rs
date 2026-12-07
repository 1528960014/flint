//! Pure Spark manager: CRUD, compilation, versioning, drafts, customization,
//! and builtin seeding (zero OpenBitFun base dependencies).

use crate::builtin::BUILTIN_SPARKS;
use crate::compiler::{compile_market_with_request, compile_with_request, SparkCompileRequest};
use crate::customization::{
    SparkCustomizationBaseline, SparkCustomizationMetadata, SparkPermissionDiff,
};
use crate::draft::SparkDraft;
use crate::lifecycle::{build_worker_revision, SparkCreateInput, SparkUpdatePatch};
use crate::model::{
    Spark, SparkAiContext, SparkMeta, SparkPermissions, SparkRuntimeProfile, SparkSource,
};
use crate::permission_policy::{resolve_policy_with_request, SparkPermissionPolicyRequest};
use crate::ports::{
    SparkCompilePort, SparkImportFromPathRequest, SparkPortError, SparkPortErrorKind,
    SparkPortFuture, SparkPortResult,
};
use crate::runtime_facade::SparkRuntimeFacade;
use crate::storage::{SparkStorage, SparkStorageError, SparkStorageErrorKind};
use chrono::Utc;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use tokio::sync::RwLock;
use uuid::Uuid;

static GLOBAL_SPARK_MANAGER: OnceLock<Arc<SparkManager>> = OnceLock::new();

/// Initialize the global SparkManager (called once at host startup).
pub fn initialize_global_spark_manager(manager: Arc<SparkManager>) {
    let _ = GLOBAL_SPARK_MANAGER.set(manager);
}

/// Get the global SparkManager, returning None if not initialized.
pub fn try_get_global_spark_manager() -> Option<Arc<SparkManager>> {
    GLOBAL_SPARK_MANAGER.get().cloned()
}

/// Pure Flint Spark lifecycle & storage manager.
pub struct SparkManager {
    sparks_root: PathBuf,
    storage: SparkStorage,
    granted_paths: RwLock<HashMap<String, Vec<PathBuf>>>,
}

impl SparkManager {
    pub fn new(sparks_root: PathBuf) -> Self {
        let storage = SparkStorage::new(sparks_root.clone());
        Self {
            sparks_root,
            storage,
            granted_paths: RwLock::new(HashMap::new()),
        }
    }

    pub fn sparks_root(&self) -> &Path {
        &self.sparks_root
    }

    pub fn spark_dir(&self, spark_id: &str) -> PathBuf {
        self.sparks_root.join(spark_id)
    }

    pub fn storage(&self) -> &SparkStorage {
        &self.storage
    }

    pub fn build_worker_revision(&self, app: &Spark, policy_json: &str) -> String {
        build_worker_revision(app, policy_json)
    }

    fn runtime_facade(&self) -> SparkRuntimeFacade<'_> {
        SparkRuntimeFacade::new(&self.storage)
    }

    pub fn compile_source(
        &self,
        spark_id: &str,
        source: &SparkSource,
        permissions: &SparkPermissions,
        appearance_mode: &str,
        workspace_root: Option<&Path>,
    ) -> SparkPortResult<String> {
        let app_data_dir = self.spark_dir(spark_id);
        let request = SparkCompileRequest::from_paths(
            spark_id,
            &app_data_dir,
            workspace_root,
            appearance_mode,
        );
        compile_with_request(source, permissions, &request)
            .map_err(|e| SparkPortError::new(SparkPortErrorKind::Backend, e.to_string()))
    }

    pub fn compile_market_source(
        &self,
        spark_id: &str,
        source: &SparkSource,
        permissions: &SparkPermissions,
        theme: &str,
        workspace_root: Option<&Path>,
    ) -> SparkPortResult<String> {
        let app_data_dir = self.spark_dir(spark_id);
        let request =
            SparkCompileRequest::from_paths(spark_id, &app_data_dir, workspace_root, theme);
        compile_market_with_request(source, permissions, &request)
            .map_err(|e| SparkPortError::new(SparkPortErrorKind::Backend, e.to_string()))
    }

    fn compile_source_with_app_data_dir(
        &self,
        spark_id: &str,
        app_data_dir: &Path,
        source: &SparkSource,
        permissions: &SparkPermissions,
        appearance_mode: &str,
        workspace_root: Option<&Path>,
    ) -> SparkPortResult<String> {
        let request = SparkCompileRequest::from_paths(
            spark_id,
            app_data_dir,
            workspace_root,
            appearance_mode,
        );
        compile_with_request(source, permissions, &request)
            .map_err(|e| SparkPortError::new(SparkPortErrorKind::Backend, e.to_string()))
    }

    pub async fn uses_market_strict_runtime(&self, spark_id: &str) -> bool {
        self.storage
            .load_meta(spark_id)
            .await
            .ok()
            .is_some_and(|meta| matches!(meta.runtime_profile, SparkRuntimeProfile::MarketStrict))
    }

    pub async fn list(&self) -> SparkPortResult<Vec<SparkMeta>> {
        self.runtime_facade().list_metadata().await
    }

    pub async fn get(&self, spark_id: &str) -> SparkPortResult<Spark> {
        self.runtime_facade()
            .load_app_ensuring_runtime_state(spark_id.to_string())
            .await
    }

    pub async fn get_meta(&self, spark_id: &str) -> SparkPortResult<SparkMeta> {
        self.storage
            .load_meta(spark_id)
            .await
            .map_err(map_storage_err)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn create(
        &self,
        name: String,
        description: String,
        icon: String,
        category: String,
        tags: Vec<String>,
        source: SparkSource,
        permissions: SparkPermissions,
        ai_context: Option<SparkAiContext>,
        workspace_root: Option<&Path>,
    ) -> SparkPortResult<Spark> {
        self.create_with_input(
            SparkCreateInput {
                name,
                description,
                icon,
                category,
                tags,
                source,
                permissions,
                ai_context,
                chrome: None,
            },
            workspace_root,
        )
        .await
    }

    pub async fn create_with_input(
        &self,
        input: SparkCreateInput,
        workspace_root: Option<&Path>,
    ) -> SparkPortResult<Spark> {
        let id = Uuid::new_v4().to_string();
        let now = Utc::now().timestamp_millis();
        let compiled_html = self.compile_source(
            &id,
            &input.source,
            &input.permissions,
            "dark",
            workspace_root,
        )?;
        self.runtime_facade()
            .create_app(id, input, compiled_html, now)
            .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn update(
        &self,
        spark_id: &str,
        name: Option<String>,
        description: Option<String>,
        icon: Option<String>,
        category: Option<String>,
        tags: Option<Vec<String>>,
        source: Option<SparkSource>,
        permissions: Option<SparkPermissions>,
        ai_context: Option<SparkAiContext>,
        workspace_root: Option<&Path>,
    ) -> SparkPortResult<Spark> {
        self.update_with_patch(
            spark_id,
            SparkUpdatePatch {
                name,
                description,
                icon,
                category,
                tags,
                source,
                permissions,
                ai_context,
                chrome: None,
            },
            workspace_root,
        )
        .await
    }

    pub async fn update_with_patch(
        &self,
        spark_id: &str,
        patch: SparkUpdatePatch,
        workspace_root: Option<&Path>,
    ) -> SparkPortResult<Spark> {
        let previous_app = self
            .storage
            .load(spark_id)
            .await
            .map_err(map_storage_err)?;
        let now = Utc::now().timestamp_millis();
        let compiled_html = if self.uses_market_strict_runtime(spark_id).await {
            self.compile_market_source(
                spark_id,
                patch.source_for_compile(&previous_app),
                patch.permissions_for_compile(&previous_app),
                "dark",
                workspace_root,
            )?
        } else {
            self.compile_source(
                spark_id,
                patch.source_for_compile(&previous_app),
                patch.permissions_for_compile(&previous_app),
                "dark",
                workspace_root,
            )?
        };
        self.runtime_facade()
            .persist_update_result_for_app(
                spark_id.to_string(),
                previous_app,
                patch,
                compiled_html,
                now,
            )
            .await
    }

    pub async fn delete(&self, spark_id: &str) -> SparkPortResult<()> {
        self.granted_paths.write().await.remove(spark_id);
        self.storage.delete(spark_id).await.map_err(map_storage_err)
    }

    pub async fn resolve_policy_for_app(
        &self,
        spark_id: &str,
        permissions: &SparkPermissions,
        workspace_root: Option<&Path>,
    ) -> serde_json::Value {
        let app_data_dir = self.spark_dir(spark_id);
        let gp = self.granted_paths.read().await;
        let granted = gp.get(spark_id).map(Vec::as_slice).unwrap_or(&[]);
        let request = SparkPermissionPolicyRequest::from_paths(
            spark_id,
            &app_data_dir,
            workspace_root,
            granted,
        );
        resolve_policy_with_request(permissions, &request)
    }

    pub async fn resolve_policy_for_draft(
        &self,
        spark_id: &str,
        draft_id: &str,
        permissions: &SparkPermissions,
        workspace_root: Option<&Path>,
    ) -> serde_json::Value {
        let app_data_dir = self.storage.draft_dir(spark_id, draft_id);
        let gp = self.granted_paths.read().await;
        let granted = gp.get(spark_id).map(Vec::as_slice).unwrap_or(&[]);
        let request = SparkPermissionPolicyRequest::from_paths(
            spark_id,
            &app_data_dir,
            workspace_root,
            granted,
        );
        resolve_policy_with_request(permissions, &request)
    }

    pub async fn granted_paths_for_app(&self, spark_id: &str) -> Vec<PathBuf> {
        let gp = self.granted_paths.read().await;
        gp.get(spark_id).cloned().unwrap_or_default()
    }

    pub async fn grant_workspace(&self, _spark_id: &str) {}

    pub async fn grant_path(&self, spark_id: &str, path: PathBuf) {
        let mut guard = self.granted_paths.write().await;
        let list = guard.entry(spark_id.to_string()).or_default();
        if !list.contains(&path) {
            list.push(path);
        }
    }

    pub async fn get_storage(
        &self,
        spark_id: &str,
        key: &str,
    ) -> SparkPortResult<serde_json::Value> {
        let storage = self
            .storage
            .load_app_storage(spark_id)
            .await
            .map_err(map_storage_err)?;
        Ok(storage.get(key).cloned().unwrap_or(serde_json::Value::Null))
    }

    pub async fn set_storage(
        &self,
        spark_id: &str,
        key: &str,
        value: serde_json::Value,
    ) -> SparkPortResult<()> {
        self.storage
            .save_app_storage(spark_id, key, value)
            .await
            .map_err(map_storage_err)
    }

    pub async fn get_draft_storage(
        &self,
        spark_id: &str,
        draft_id: &str,
        key: &str,
    ) -> SparkPortResult<serde_json::Value> {
        let storage = self
            .storage
            .load_draft_storage(spark_id, draft_id)
            .await
            .map_err(map_storage_err)?;
        Ok(storage.get(key).cloned().unwrap_or(serde_json::Value::Null))
    }

    pub async fn set_draft_storage(
        &self,
        spark_id: &str,
        draft_id: &str,
        key: &str,
        value: serde_json::Value,
    ) -> SparkPortResult<()> {
        self.storage
            .save_draft_storage(spark_id, draft_id, key, value)
            .await
            .map_err(map_storage_err)
    }

    pub async fn create_draft(
        &self,
        spark_id: &str,
        appearance_mode: &str,
        workspace_root: Option<&Path>,
    ) -> SparkPortResult<SparkDraft> {
        let app = self.get(spark_id).await?;
        let now = Utc::now().timestamp_millis();
        let draft_id = Uuid::new_v4().to_string();
        let compiled_html = self.compile_source_with_app_data_dir(
            spark_id,
            &self.storage.draft_dir(spark_id, &draft_id),
            &app.source,
            &app.permissions,
            appearance_mode,
            workspace_root,
        )?;
        let draft_root = self
            .storage
            .draft_dir(spark_id, &draft_id)
            .to_string_lossy()
            .to_string();
        self.runtime_facade()
            .persist_draft_for_app(
                spark_id.to_string(),
                draft_id,
                draft_root,
                app,
                compiled_html,
                now,
            )
            .await
    }

    pub async fn get_draft(
        &self,
        spark_id: &str,
        draft_id: &str,
    ) -> SparkPortResult<SparkDraft> {
        self.runtime_facade()
            .get_draft(
                spark_id.to_string(),
                draft_id.to_string(),
                self.draft_root_string(spark_id, draft_id),
            )
            .await
    }

    pub async fn sync_draft_from_fs(
        &self,
        spark_id: &str,
        draft_id: &str,
        appearance_mode: &str,
        workspace_root: Option<&Path>,
    ) -> SparkPortResult<SparkDraft> {
        let draft = self.get_draft(spark_id, draft_id).await?;
        let now = Utc::now().timestamp_millis();
        let compiled_html = self.compile_source_with_app_data_dir(
            spark_id,
            &self.storage.draft_dir(spark_id, draft_id),
            &draft.app.source,
            &draft.app.permissions,
            appearance_mode,
            workspace_root,
        )?;
        self.runtime_facade()
            .persist_draft_source_sync_result(draft, compiled_html, now)
            .await
    }

    pub async fn set_draft_permissions(
        &self,
        spark_id: &str,
        draft_id: &str,
        permissions: SparkPermissions,
        appearance_mode: &str,
        workspace_root: Option<&Path>,
    ) -> SparkPortResult<SparkDraft> {
        let draft = self.get_draft(spark_id, draft_id).await?;
        let now = Utc::now().timestamp_millis();
        let compiled_html = self.compile_source_with_app_data_dir(
            spark_id,
            &self.storage.draft_dir(spark_id, draft_id),
            &draft.app.source,
            &permissions,
            appearance_mode,
            workspace_root,
        )?;
        self.runtime_facade()
            .persist_draft_permission_update_result(draft, permissions, compiled_html, now)
            .await
    }

    pub async fn permission_diff_for_draft(
        &self,
        spark_id: &str,
        draft_id: &str,
    ) -> SparkPortResult<SparkPermissionDiff> {
        self.runtime_facade()
            .permission_diff_for_draft(spark_id.to_string(), draft_id.to_string())
            .await
    }

    pub async fn apply_draft(
        &self,
        spark_id: &str,
        draft_id: &str,
        appearance_mode: &str,
        workspace_root: Option<&Path>,
    ) -> SparkPortResult<Spark> {
        let current = self.get(spark_id).await?;
        let draft_app = self
            .storage
            .load_draft_app(spark_id, draft_id)
            .await
            .map_err(map_storage_err)?;
        let now = Utc::now().timestamp_millis();
        let compiled_html = self.compile_source(
            spark_id,
            &draft_app.source,
            &draft_app.permissions,
            appearance_mode,
            workspace_root,
        )?;
        self.runtime_facade()
            .apply_draft_app(
                current,
                draft_id.to_string(),
                draft_app,
                compiled_html,
                self.customization_baseline(spark_id),
                now,
            )
            .await
    }

    pub async fn discard_draft(&self, spark_id: &str, draft_id: &str) -> SparkPortResult<()> {
        self.runtime_facade()
            .discard_draft(spark_id.to_string(), draft_id.to_string())
            .await
    }

    pub async fn mark_stale_drafts_for_cleanup(&self) -> SparkPortResult<Vec<PathBuf>> {
        self.storage
            .mark_stale_drafts_for_cleanup()
            .await
            .map_err(map_storage_err)
    }

    pub async fn cleanup_marked_drafts(&self, targets: Vec<PathBuf>) -> SparkPortResult<()> {
        self.storage
            .cleanup_marked_drafts(targets)
            .await
            .map_err(map_storage_err)
    }

    pub async fn load_customization_metadata(
        &self,
        spark_id: &str,
    ) -> SparkPortResult<Option<SparkCustomizationMetadata>> {
        self.storage
            .load_customization_metadata(spark_id)
            .await
            .map_err(map_storage_err)
    }

    pub async fn save_customization_metadata(
        &self,
        spark_id: &str,
        metadata: &SparkCustomizationMetadata,
    ) -> SparkPortResult<()> {
        self.storage
            .save_customization_metadata(spark_id, metadata)
            .await
            .map_err(map_storage_err)
    }

    pub fn draft_dir(&self, spark_id: &str, draft_id: &str) -> PathBuf {
        self.storage.draft_dir(spark_id, draft_id)
    }

    fn draft_root_string(&self, spark_id: &str, draft_id: &str) -> String {
        self.storage
            .draft_dir(spark_id, draft_id)
            .to_string_lossy()
            .to_string()
    }

    fn customization_baseline(&self, spark_id: &str) -> SparkCustomizationBaseline {
        if let Some(builtin) = BUILTIN_SPARKS
            .iter()
            .find(|builtin| builtin.id == spark_id)
        {
            SparkCustomizationBaseline::Builtin {
                builtin_id: builtin.id.to_string(),
                builtin_version: builtin.version,
            }
        } else {
            SparkCustomizationBaseline::UserCreated
        }
    }

    pub async fn mark_builtin_update_available(
        &self,
        spark_id: &str,
        builtin_version: u32,
        source_hash: &str,
        detected_at: i64,
    ) -> SparkPortResult<bool> {
        self.runtime_facade()
            .mark_builtin_update_available(
                spark_id.to_string(),
                builtin_version,
                source_hash.to_string(),
                detected_at,
            )
            .await
    }

    pub async fn decline_builtin_update(
        &self,
        spark_id: &str,
        builtin_version: u32,
        source_hash: &str,
        declined_at: i64,
    ) -> SparkPortResult<Option<SparkCustomizationMetadata>> {
        self.runtime_facade()
            .decline_builtin_update(
                spark_id.to_string(),
                builtin_version,
                source_hash.to_string(),
                declined_at,
            )
            .await
    }

    pub async fn mark_deps_installed(&self, spark_id: &str) -> SparkPortResult<Spark> {
        self.runtime_facade()
            .mark_deps_installed(spark_id.to_string())
            .await
    }

    pub async fn set_display_name(
        &self,
        spark_id: &str,
        display_name: Option<String>,
    ) -> SparkPortResult<Spark> {
        self.runtime_facade()
            .set_display_name(spark_id.to_string(), display_name)
            .await
    }

    pub async fn set_icon(&self, spark_id: &str, icon: String) -> SparkPortResult<Spark> {
        self.runtime_facade()
            .set_icon(spark_id.to_string(), icon)
            .await
    }

    pub async fn clear_worker_restart_required(&self, spark_id: &str) -> SparkPortResult<Spark> {
        self.runtime_facade()
            .clear_worker_restart_required(spark_id.to_string())
            .await
    }

    pub async fn list_versions(&self, spark_id: &str) -> SparkPortResult<Vec<u32>> {
        self.storage
            .list_versions(spark_id)
            .await
            .map_err(map_storage_err)
    }

    pub async fn rollback(&self, spark_id: &str, version: u32) -> SparkPortResult<Spark> {
        let now = Utc::now().timestamp_millis();
        self.runtime_facade()
            .rollback(spark_id.to_string(), version, now)
            .await
    }

    pub async fn recompile(
        &self,
        spark_id: &str,
        appearance_mode: &str,
        workspace_root: Option<&Path>,
    ) -> SparkPortResult<Spark> {
        let app = self
            .storage
            .load(spark_id)
            .await
            .map_err(map_storage_err)?;
        let compiled_html = self.compile_source(
            spark_id,
            &app.source,
            &app.permissions,
            appearance_mode,
            workspace_root,
        )?;
        self.runtime_facade()
            .persist_recompile_result_for_app(app, compiled_html, Utc::now().timestamp_millis())
            .await
    }

    pub async fn sync_from_fs(
        &self,
        spark_id: &str,
        appearance_mode: &str,
        workspace_root: Option<&Path>,
    ) -> SparkPortResult<Spark> {
        let previous_app = self
            .storage
            .load(spark_id)
            .await
            .map_err(map_storage_err)?;
        let source = self
            .storage
            .load_source_only(spark_id)
            .await
            .map_err(map_storage_err)?;
        let compiled_html = self.compile_source(
            spark_id,
            &source,
            &previous_app.permissions,
            appearance_mode,
            workspace_root,
        )?;
        self.runtime_facade()
            .persist_sync_from_fs_result_for_app(
                spark_id.to_string(),
                previous_app,
                source,
                compiled_html,
                Utc::now().timestamp_millis(),
            )
            .await
    }

    pub async fn import_from_path(
        &self,
        source_path: PathBuf,
        workspace_root: Option<&Path>,
    ) -> SparkPortResult<Spark> {
        let id = Uuid::new_v4().to_string();
        let imported_at = Utc::now().timestamp_millis();
        self.runtime_facade()
            .import_from_path(
                &self.storage,
                self,
                SparkImportFromPathRequest {
                    source_path,
                    app_id: id,
                    appearance_mode: "dark".to_string(),
                    workspace_root: workspace_root.map(Path::to_path_buf),
                    imported_at,
                    recompiled_at: Utc::now().timestamp_millis(),
                },
            )
            .await
    }
}

impl SparkCompilePort for SparkManager {
    fn compile_app(
        &self,
        app_id: String,
        source: SparkSource,
        permissions: SparkPermissions,
        appearance_mode: String,
        workspace_root: Option<PathBuf>,
    ) -> SparkPortFuture<'_, String> {
        Box::pin(async move {
            self.compile_source(
                &app_id,
                &source,
                &permissions,
                &appearance_mode,
                workspace_root.as_deref(),
            )
        })
    }
}

fn map_storage_err(err: SparkStorageError) -> SparkPortError {
    let kind = match err.kind() {
        SparkStorageErrorKind::NotFound => SparkPortErrorKind::NotFound,
        SparkStorageErrorKind::Validation => SparkPortErrorKind::InvalidInput,
        SparkStorageErrorKind::Deserialization => SparkPortErrorKind::Deserialization,
        SparkStorageErrorKind::Io => SparkPortErrorKind::Io,
        SparkStorageErrorKind::Backend => SparkPortErrorKind::Backend,
    };
    SparkPortError::new(kind, err.message())
}

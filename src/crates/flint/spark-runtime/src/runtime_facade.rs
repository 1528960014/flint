//! Storage-backed Spark runtime-state facade.
//!
//! The facade owns portable state transitions and persistence sequencing for
//! Spark manager workflows. Host-specific compile, filesystem, process, and
//! dispatch IO stay outside product-domains.

use crate::customization::{
    apply_draft_customization_metadata, decline_builtin_update_metadata,
    declined_builtin_update_needs_local_snapshot, is_current_declined_builtin_update,
    mark_builtin_update_available_metadata, MiniAppCustomizationLocalSnapshot,
    SparkCustomizationBaseline, SparkCustomizationMetadata,
};
use crate::draft::{build_draft_manifest, build_draft_response, SparkDraft, SparkDraftManifest};
use crate::lifecycle::{
    apply_display_name, apply_draft_permission_update_result, apply_draft_source_sync_result,
    apply_draft_to_active, apply_import_runtime_state, apply_recompile_result,
    apply_sync_from_fs_result, apply_update_patch, build_created_app,
    clear_worker_restart_required_state, ensure_runtime_state, mark_deps_installed_state,
    prepare_draft_app, prepare_rollback_app, SparkCreateInput, SparkUpdatePatch,
};
use crate::model::{Spark, SparkMeta, SparkSource};
use crate::ports::{
    MiniAppImportPort, SparkCompilePort, SparkImportFromPathRequest, SparkPortError,
    SparkPortErrorKind, SparkPortResult, SparkStoragePort,
};
use crate::storage_layout::{
    build_import_bundle_plan, MiniAppImportBundlePlanError, SparkImportBundleWriteRequest,
};

fn validate_chrome(chrome: Option<&crate::chrome::SparkChrome>) -> SparkPortResult<()> {
    if let Some(chrome) = chrome {
        chrome
            .validate()
            .map_err(|error| SparkPortError::new(SparkPortErrorKind::InvalidInput, error))?;
    }
    Ok(())
}

fn validate_spark_surfaces(
    spark_surfaces: Option<&crate::model::SparkSurfaceManifest>,
) -> SparkPortResult<()> {
    if let Some(surfaces) = spark_surfaces {
        surfaces
            .validate()
            .map_err(|error| SparkPortError::new(SparkPortErrorKind::InvalidInput, error))?;
    }
    Ok(())
}

/// Storage-backed facade for Spark runtime-state lifecycle transitions.
pub struct SparkRuntimeFacade<'a> {
    storage: &'a dyn SparkStoragePort,
}

impl<'a> SparkRuntimeFacade<'a> {
    pub fn new(storage: &'a dyn SparkStoragePort) -> Self {
        Self { storage }
    }

    pub async fn list_metadata(&self) -> SparkPortResult<Vec<SparkMeta>> {
        let ids = self.storage.list_app_ids().await?;
        let mut metas = Vec::with_capacity(ids.len());
        for id in ids {
            if let Ok(meta) = self.storage.load_meta(id).await {
                metas.push(meta);
            }
        }
        metas.sort_by_key(|meta| std::cmp::Reverse(meta.updated_at));
        Ok(metas)
    }

    pub async fn load_app_ensuring_runtime_state(&self, app_id: String) -> SparkPortResult<Spark> {
        let mut app = self.storage.load(app_id).await?;
        if ensure_runtime_state(&mut app) {
            self.storage.save(app.clone()).await?;
        }
        Ok(app)
    }

    pub async fn create_app(
        &self,
        id: String,
        input: SparkCreateInput,
        compiled_html: String,
        now: i64,
    ) -> SparkPortResult<Spark> {
        validate_chrome(input.chrome.as_ref())?;
        validate_spark_surfaces(input.spark_surfaces.as_ref())?;
        let app = build_created_app(id, input, compiled_html, now);
        self.storage.save(app.clone()).await?;
        Ok(app)
    }

    pub async fn persist_update_result_for_app(
        &self,
        app_id: String,
        previous_app: Spark,
        patch: SparkUpdatePatch,
        compiled_html: String,
        now: i64,
    ) -> SparkPortResult<Spark> {
        validate_chrome(patch.chrome.as_ref())?;
        validate_spark_surfaces(patch.spark_surfaces.as_ref())?;
        let app = apply_update_patch(&previous_app, patch, compiled_html, now);
        self.storage
            .save_version(app_id, previous_app.version, previous_app)
            .await?;
        self.storage.save(app.clone()).await?;
        Ok(app)
    }

    pub async fn persist_draft_for_app(
        &self,
        app_id: String,
        draft_id: String,
        draft_root: String,
        app: Spark,
        compiled_html: String,
        now: i64,
    ) -> SparkPortResult<SparkDraft> {
        let app = prepare_draft_app(app, compiled_html, now);
        let manifest = build_draft_manifest(app_id.clone(), draft_id, app.version, now);
        self.save_draft_with_manifest(app_id, draft_root, app, manifest)
            .await
    }

    pub async fn get_draft(
        &self,
        app_id: String,
        draft_id: String,
        draft_root: String,
    ) -> SparkPortResult<SparkDraft> {
        let app = self
            .storage
            .load_draft_app(app_id.clone(), draft_id.clone())
            .await?;
        let manifest = self.load_draft_manifest(app_id, draft_id).await?;
        Ok(build_draft_response(draft_root, app, manifest))
    }

    pub async fn persist_draft_source_sync_result(
        &self,
        draft: SparkDraft,
        compiled_html: String,
        now: i64,
    ) -> SparkPortResult<SparkDraft> {
        let app_id = draft.app_id.clone();
        let draft_root = draft.draft_root.clone();
        let mut manifest = manifest_from_draft(&draft);
        validate_chrome(draft.app.chrome.as_ref())?;
        validate_spark_surfaces(draft.app.spark_surfaces.as_ref())?;
        let app = apply_draft_source_sync_result(draft.app, compiled_html, now);
        manifest.updated_at = app.updated_at;
        self.save_draft_with_manifest(app_id, draft_root, app, manifest)
            .await
    }

    pub async fn persist_draft_permission_update_result(
        &self,
        draft: SparkDraft,
        permissions: crate::model::SparkPermissions,
        compiled_html: String,
        now: i64,
    ) -> SparkPortResult<SparkDraft> {
        let app_id = draft.app_id.clone();
        let draft_root = draft.draft_root.clone();
        let mut manifest = manifest_from_draft(&draft);
        let app = apply_draft_permission_update_result(draft.app, permissions, compiled_html, now);
        manifest.updated_at = app.updated_at;
        self.save_draft_with_manifest(app_id, draft_root, app, manifest)
            .await
    }

    pub async fn permission_diff_for_draft(
        &self,
        app_id: String,
        draft_id: String,
    ) -> SparkPortResult<crate::customization::SparkPermissionDiff> {
        let active = self.load_app_ensuring_runtime_state(app_id.clone()).await?;
        let draft = self.storage.load_draft_app(app_id, draft_id).await?;
        Ok(crate::customization::diff_permissions(
            &active.permissions,
            &draft.permissions,
        ))
    }

    pub async fn apply_loaded_draft(
        &self,
        current: Spark,
        draft: SparkDraft,
        compiled_html: String,
        baseline: SparkCustomizationBaseline,
        now: i64,
    ) -> SparkPortResult<Spark> {
        self.apply_draft_app(
            current,
            draft.draft_id,
            draft.app,
            compiled_html,
            baseline,
            now,
        )
        .await
    }

    pub async fn apply_draft_app(
        &self,
        current: Spark,
        draft_id: String,
        draft_app: Spark,
        compiled_html: String,
        baseline: SparkCustomizationBaseline,
        now: i64,
    ) -> SparkPortResult<Spark> {
        validate_chrome(draft_app.chrome.as_ref())?;
        validate_spark_surfaces(draft_app.spark_surfaces.as_ref())?;
        let app_id = current.id.clone();
        let app = apply_draft_to_active(&current, draft_app, compiled_html, now);
        if app.version != current.version {
            self.storage
                .save_version(app_id.clone(), current.version, current)
                .await?;
        }
        self.storage.save(app.clone()).await?;
        self.record_draft_applied(app_id, draft_id, baseline, now)
            .await?;
        Ok(app)
    }

    pub async fn discard_draft(&self, app_id: String, draft_id: String) -> SparkPortResult<()> {
        self.storage.delete_draft(app_id, draft_id).await
    }

    pub async fn mark_builtin_update_available(
        &self,
        app_id: String,
        builtin_version: u32,
        source_hash: String,
        detected_at: i64,
    ) -> SparkPortResult<bool> {
        let Some(metadata) = self
            .storage
            .load_customization_metadata(app_id.clone())
            .await?
        else {
            return Ok(false);
        };
        let declined_update_current = self
            .has_matching_declined_builtin_update(&app_id, &metadata, &source_hash)
            .await?;
        let decision = mark_builtin_update_available_metadata(
            metadata,
            builtin_version,
            &source_hash,
            detected_at,
            declined_update_current,
        );
        if decision.metadata_changed {
            self.storage
                .save_customization_metadata(app_id, decision.metadata)
                .await?;
        }
        Ok(decision.should_surface_update)
    }

    pub async fn decline_builtin_update(
        &self,
        app_id: String,
        builtin_version: u32,
        source_hash: String,
        declined_at: i64,
    ) -> SparkPortResult<Option<SparkCustomizationMetadata>> {
        let Some(metadata) = self
            .storage
            .load_customization_metadata(app_id.clone())
            .await?
        else {
            return Ok(None);
        };
        let local_snapshot = self.storage.load(app_id.clone()).await.ok().map(|app| {
            MiniAppCustomizationLocalSnapshot {
                version: app.version,
                updated_at: app.updated_at,
            }
        });
        let metadata = decline_builtin_update_metadata(
            metadata,
            builtin_version,
            &source_hash,
            declined_at,
            local_snapshot,
        );
        self.storage
            .save_customization_metadata(app_id, metadata.clone())
            .await?;
        Ok(Some(metadata))
    }

    pub async fn mark_deps_installed(&self, app_id: String) -> SparkPortResult<Spark> {
        let mut app = self.storage.load(app_id).await?;
        mark_deps_installed_state(&mut app);
        self.storage.save(app.clone()).await?;
        Ok(app)
    }

    /// Set or clear the user display-name override. Metadata-only: no compile,
    /// no version snapshot, no worker restart. Skips the write when unchanged.
    pub async fn set_display_name(
        &self,
        app_id: String,
        display_name: Option<String>,
    ) -> SparkPortResult<Spark> {
        let mut app = self.storage.load(app_id).await?;
        if apply_display_name(&mut app, display_name.as_deref()) {
            self.storage.save(app.clone()).await?;
        }
        Ok(app)
    }

    /// Update the Spark icon without recompiling, snapshotting a version, or restarting workers.
    pub async fn set_icon(&self, app_id: String, icon: String) -> SparkPortResult<Spark> {
        let mut app = self.storage.load(app_id).await?;
        let trimmed = icon.trim();
        if !trimmed.is_empty() && app.icon != trimmed {
            app.icon = trimmed.to_string();
            self.storage.save(app.clone()).await?;
        }
        Ok(app)
    }

    pub async fn clear_worker_restart_required(&self, app_id: String) -> SparkPortResult<Spark> {
        let mut app = self.storage.load(app_id).await?;
        if clear_worker_restart_required_state(&mut app) {
            self.storage.save(app.clone()).await?;
        }
        Ok(app)
    }

    pub async fn rollback(&self, app_id: String, version: u32, now: i64) -> SparkPortResult<Spark> {
        let current = self.storage.load(app_id.clone()).await?;
        let target = self.storage.load_version(app_id.clone(), version).await?;
        let app = prepare_rollback_app(&current, target, now);
        self.storage
            .save_version(app_id, current.version, current)
            .await?;
        self.storage.save(app.clone()).await?;
        Ok(app)
    }

    pub async fn persist_recompile_result(
        &self,
        app_id: String,
        compiled_html: String,
        now: i64,
    ) -> SparkPortResult<Spark> {
        let app = self.storage.load(app_id).await?;
        self.persist_recompile_result_for_app(app, compiled_html, now)
            .await
    }

    pub async fn persist_recompile_result_for_app(
        &self,
        mut app: Spark,
        compiled_html: String,
        now: i64,
    ) -> SparkPortResult<Spark> {
        apply_recompile_result(&mut app, compiled_html, now);
        self.storage.save(app.clone()).await?;
        Ok(app)
    }

    pub async fn persist_sync_from_fs_result(
        &self,
        app_id: String,
        source: SparkSource,
        compiled_html: String,
        now: i64,
    ) -> SparkPortResult<Spark> {
        let previous = self.storage.load(app_id.clone()).await?;
        self.persist_sync_from_fs_result_for_app(app_id, previous, source, compiled_html, now)
            .await
    }

    pub async fn persist_sync_from_fs_result_for_app(
        &self,
        app_id: String,
        previous: Spark,
        source: SparkSource,
        compiled_html: String,
        now: i64,
    ) -> SparkPortResult<Spark> {
        let app = apply_sync_from_fs_result(&previous, source, compiled_html, now);
        if app.version != previous.version {
            self.storage
                .save_version(app_id, previous.version, previous)
                .await?;
        }
        self.storage.save(app.clone()).await?;
        Ok(app)
    }

    pub async fn persist_import_runtime_state(&self, mut app: Spark) -> SparkPortResult<Spark> {
        apply_import_runtime_state(&mut app);
        self.storage.save(app.clone()).await?;
        Ok(app)
    }

    pub async fn import_from_path(
        &self,
        import_port: &dyn MiniAppImportPort,
        compile_port: &dyn SparkCompilePort,
        request: SparkImportFromPathRequest,
    ) -> SparkPortResult<Spark> {
        let meta_content = import_port
            .read_import_meta_json(request.source_path.clone())
            .await?;
        let plan = build_import_bundle_plan(&request.app_id, &meta_content, request.imported_at)
            .map_err(map_import_bundle_plan_error)?;
        import_port
            .write_import_bundle(SparkImportBundleWriteRequest {
                source_path: request.source_path,
                app_id: request.app_id.clone(),
                meta_json: plan.meta_json,
                esm_dependencies_json: plan.esm_dependencies_json,
                package_json: plan.package_json,
                storage_json: plan.storage_json,
                compiled_html: plan.compiled_html,
            })
            .await?;

        let app = self.storage.load(request.app_id.clone()).await?;
        let compiled_html = compile_port
            .compile_app(
                app.id.clone(),
                app.source.clone(),
                app.permissions.clone(),
                request.appearance_mode,
                request.workspace_root,
            )
            .await?;
        let app = self
            .persist_recompile_result_for_app(app, compiled_html, request.recompiled_at)
            .await?;
        self.persist_import_runtime_state(app).await
    }

    async fn load_draft_manifest(
        &self,
        app_id: String,
        draft_id: String,
    ) -> SparkPortResult<SparkDraftManifest> {
        let value = self.storage.load_draft_manifest(app_id, draft_id).await?;
        serde_json::from_value(value).map_err(|error| {
            SparkPortError::new(
                SparkPortErrorKind::Deserialization,
                format!("Invalid draft manifest: {error}"),
            )
        })
    }

    async fn save_draft_with_manifest(
        &self,
        app_id: String,
        draft_root: String,
        app: Spark,
        manifest: SparkDraftManifest,
    ) -> SparkPortResult<SparkDraft> {
        let manifest_value = serde_json::to_value(&manifest).map_err(|error| {
            SparkPortError::new(
                SparkPortErrorKind::Deserialization,
                format!("Invalid draft manifest: {error}"),
            )
        })?;
        self.storage
            .save_draft(
                app_id,
                manifest.draft_id.clone(),
                app.clone(),
                manifest_value,
            )
            .await?;
        Ok(build_draft_response(draft_root, app, manifest))
    }

    async fn record_draft_applied(
        &self,
        app_id: String,
        draft_id: String,
        baseline: SparkCustomizationBaseline,
        now: i64,
    ) -> SparkPortResult<()> {
        let existing = self
            .storage
            .load_customization_metadata(app_id.clone())
            .await?;
        let metadata = apply_draft_customization_metadata(existing, baseline, &draft_id, now);
        self.storage
            .save_customization_metadata(app_id, metadata)
            .await
    }

    async fn has_matching_declined_builtin_update(
        &self,
        app_id: &str,
        metadata: &SparkCustomizationMetadata,
        source_hash: &str,
    ) -> SparkPortResult<bool> {
        let local_snapshot = if declined_builtin_update_needs_local_snapshot(metadata, source_hash)
        {
            self.storage.load(app_id.to_string()).await.ok().map(|app| {
                MiniAppCustomizationLocalSnapshot {
                    version: app.version,
                    updated_at: app.updated_at,
                }
            })
        } else {
            None
        };

        Ok(is_current_declined_builtin_update(
            metadata,
            source_hash,
            local_snapshot,
        ))
    }
}

fn map_import_bundle_plan_error(error: MiniAppImportBundlePlanError) -> SparkPortError {
    match error {
        MiniAppImportBundlePlanError::InvalidMeta(source) => SparkPortError::new(
            SparkPortErrorKind::Deserialization,
            format!("Invalid meta.json: {source}"),
        ),
        MiniAppImportBundlePlanError::MetaSerialization(source)
        | MiniAppImportBundlePlanError::PackageSerialization(source) => {
            SparkPortError::new(SparkPortErrorKind::Deserialization, source.to_string())
        }
    }
}

fn manifest_from_draft(draft: &SparkDraft) -> SparkDraftManifest {
    SparkDraftManifest {
        app_id: draft.app_id.clone(),
        draft_id: draft.draft_id.clone(),
        source_version: draft.source_version,
        status: draft.status.clone(),
        created_at: draft.created_at,
        updated_at: draft.updated_at,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{SparkPermissions, SparkRuntimeState};
    use crate::ports::SparkPortFuture;
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct MemoryStorage {
        saved: Arc<Mutex<Vec<Spark>>>,
        customization_metadata: Arc<Mutex<Option<SparkCustomizationMetadata>>>,
    }

    impl SparkStoragePort for MemoryStorage {
        fn list_app_ids(&self) -> SparkPortFuture<'_, Vec<String>> {
            Box::pin(async { unreachable!("not needed for import runtime-state facade test") })
        }

        fn load(&self, _app_id: String) -> SparkPortFuture<'_, Spark> {
            Box::pin(async { unreachable!("not needed for import runtime-state facade test") })
        }

        fn load_meta(&self, _app_id: String) -> SparkPortFuture<'_, SparkMeta> {
            Box::pin(async { unreachable!("not needed for import runtime-state facade test") })
        }

        fn load_source(&self, _app_id: String) -> SparkPortFuture<'_, SparkSource> {
            Box::pin(async { unreachable!("not needed for import runtime-state facade test") })
        }

        fn save(&self, app: Spark) -> SparkPortFuture<'_, ()> {
            let saved = self.saved.clone();
            Box::pin(async move {
                saved.lock().unwrap().push(app);
                Ok(())
            })
        }

        fn save_version(
            &self,
            _app_id: String,
            _version: u32,
            _app: Spark,
        ) -> SparkPortFuture<'_, ()> {
            Box::pin(async { unreachable!("not needed for import runtime-state facade test") })
        }

        fn load_app_storage(&self, _app_id: String) -> SparkPortFuture<'_, serde_json::Value> {
            Box::pin(async { unreachable!("not needed for import runtime-state facade test") })
        }

        fn save_app_storage(
            &self,
            _app_id: String,
            _key: String,
            _value: serde_json::Value,
        ) -> SparkPortFuture<'_, ()> {
            Box::pin(async { unreachable!("not needed for import runtime-state facade test") })
        }

        fn load_draft_app(&self, _app_id: String, _draft_id: String) -> SparkPortFuture<'_, Spark> {
            Box::pin(async { unreachable!("not needed for import runtime-state facade test") })
        }

        fn load_draft_manifest(
            &self,
            _app_id: String,
            _draft_id: String,
        ) -> SparkPortFuture<'_, serde_json::Value> {
            Box::pin(async { unreachable!("not needed for import runtime-state facade test") })
        }

        fn save_draft(
            &self,
            _app_id: String,
            _draft_id: String,
            _app: Spark,
            _manifest: serde_json::Value,
        ) -> SparkPortFuture<'_, ()> {
            Box::pin(async { unreachable!("not needed for import runtime-state facade test") })
        }

        fn delete_draft(&self, _app_id: String, _draft_id: String) -> SparkPortFuture<'_, ()> {
            Box::pin(async { unreachable!("not needed for import runtime-state facade test") })
        }

        fn load_customization_metadata(
            &self,
            _app_id: String,
        ) -> SparkPortFuture<'_, Option<SparkCustomizationMetadata>> {
            let customization_metadata = self.customization_metadata.clone();
            Box::pin(async move { Ok(customization_metadata.lock().unwrap().clone()) })
        }

        fn save_customization_metadata(
            &self,
            _app_id: String,
            _metadata: SparkCustomizationMetadata,
        ) -> SparkPortFuture<'_, ()> {
            Box::pin(async { unreachable!("not needed for import runtime-state facade test") })
        }

        fn delete(&self, _app_id: String) -> SparkPortFuture<'_, ()> {
            Box::pin(async { unreachable!("not needed for import runtime-state facade test") })
        }

        fn list_versions(&self, _app_id: String) -> SparkPortFuture<'_, Vec<u32>> {
            Box::pin(async { unreachable!("not needed for import runtime-state facade test") })
        }

        fn load_version(&self, _app_id: String, _version: u32) -> SparkPortFuture<'_, Spark> {
            Box::pin(async { unreachable!("not needed for import runtime-state facade test") })
        }
    }

    fn imported_app() -> Spark {
        Spark {
            chrome: None,
            id: "imported".to_string(),
            name: "Imported".to_string(),
            description: "Imported app".to_string(),
            icon: "box".to_string(),
            category: "utility".to_string(),
            tags: Vec::new(),
            version: 7,
            created_at: 11,
            updated_at: 12,
            source: SparkSource::default(),
            compiled_html: "<html></html>".to_string(),
            permissions: SparkPermissions::default(),
            ai_context: None,
            runtime: SparkRuntimeState::default(),
            runtime_profile: Default::default(),
            i18n: None,
            display_name: None,
            spark_surfaces: None,
        }
    }

    #[test]
    fn import_runtime_state_facade_applies_state_and_persists_once() {
        let storage = MemoryStorage::default();
        let saved = storage.saved.clone();
        let facade = SparkRuntimeFacade::new(&storage);

        let app = block_on(facade.persist_import_runtime_state(imported_app())).unwrap();

        assert_eq!(app.runtime.source_revision, "src:7:12");
        assert_eq!(app.runtime.deps_revision, "");
        assert!(!app.runtime.deps_dirty);
        assert!(app.runtime.worker_restart_required);
        assert!(!app.runtime.ui_recompile_required);
        let saved = saved.lock().unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].id, app.id);
        assert_eq!(
            saved[0].runtime.source_revision,
            app.runtime.source_revision
        );
        assert_eq!(saved[0].runtime.deps_revision, app.runtime.deps_revision);
    }

    fn block_on<T>(future: impl std::future::Future<Output = T>) -> T {
        let waker = std::task::Waker::noop();
        let mut context = std::task::Context::from_waker(waker);
        let mut future = std::pin::pin!(future);
        match future.as_mut().poll(&mut context) {
            std::task::Poll::Ready(value) => value,
            std::task::Poll::Pending => panic!("test future unexpectedly pending"),
        }
    }
}

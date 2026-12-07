//! Built-in Sparks seeding coordinator (idempotent on startup / upgrade).

pub use crate::builtin_io::{
    prepare_builtin_seed_bundle_files, read_builtin_install_marker, write_builtin_install_marker,
    MiniAppBuiltinIoError as SparkBuiltinIoError, MiniAppBuiltinIoResult as SparkBuiltinIoResult,
};
pub use crate::builtin_spec::*;

use crate::manager::SparkManager;
use crate::ports::{SparkPortError, SparkPortErrorKind, SparkPortFuture, SparkPortResult};
use chrono::Utc;
use std::sync::Arc;

/// Seed all built-in Sparks into the user's sparks directory.
/// Idempotent: skips Sparks whose on-disk marker hash matches the bundled content,
/// and preserves `storage.json` and `display_name` across upgrades.
pub async fn seed_builtin_sparks(manager: &Arc<SparkManager>) -> SparkPortResult<()> {
    let host = SparkBuiltinSeedHost {
        manager: Arc::clone(manager),
    };
    for report in seed_builtin_miniapps_with_host(&host).await {
        log_builtin_seed_report(report);
    }
    Ok(())
}

struct SparkBuiltinSeedHost {
    manager: Arc<SparkManager>,
}

impl BuiltinSparkSeedHost for SparkBuiltinSeedHost {
    fn now_ms(&self) -> i64 {
        Utc::now().timestamp_millis()
    }

    fn installed_marker(
        &self,
        app_id: &'static str,
    ) -> SparkPortFuture<'_, Option<BuiltinInstallMarker>> {
        Box::pin(async move {
            let marker_path = self.manager.spark_dir(app_id).join(BUILTIN_INSTALL_MARKER);
            read_builtin_install_marker(&marker_path)
                .await
                .map_err(map_builtin_io_err)
        })
    }

    fn has_local_override(&self, app_id: &'static str) -> SparkPortFuture<'_, bool> {
        Box::pin(async move {
            match self.manager.load_customization_metadata(app_id).await {
                Ok(Some(metadata)) => Ok(metadata.local_override),
                Ok(None) => Ok(false),
                Err(e) => {
                    log::warn!(
                        "read customization metadata for builtin spark '{}' failed: {}",
                        app_id,
                        e
                    );
                    Ok(false)
                }
            }
        })
    }

    fn record_available_update(
        &self,
        app_id: &'static str,
        version: u32,
        content_hash: String,
        now_ms: i64,
    ) -> SparkPortFuture<'_, bool> {
        Box::pin(async move {
            self.manager
                .mark_builtin_update_available(app_id, version, &content_hash, now_ms)
                .await
        })
    }

    fn seed_bundle(&self, request: BuiltinSparkSeedBundleRequest) -> SparkPortFuture<'_, ()> {
        Box::pin(async move {
            let app_dir = self.manager.spark_dir(request.app.id);
            prepare_builtin_seed_bundle_files(&app_dir, request.app, request.seeded_at_ms)
                .await
                .map_err(map_builtin_io_err)?;
            self.manager.recompile(request.app.id, "dark", None).await?;
            Ok(())
        })
    }

    fn write_seed_markers(
        &self,
        app_id: &'static str,
        artifacts: BuiltinSeedArtifacts,
    ) -> SparkPortFuture<'_, ()> {
        Box::pin(async move {
            let app_dir = self.manager.spark_dir(app_id);
            write_builtin_install_marker(&app_dir.join(BUILTIN_INSTALL_MARKER), &artifacts.marker)
                .await
                .map_err(map_builtin_io_err)
        })
    }
}

fn log_builtin_seed_report(report: BuiltinSparkSeedReport) {
    match report.outcome {
        Ok(BuiltinSparkSeedOutcome::Skipped) => {}
        Ok(BuiltinSparkSeedOutcome::Seeded {
            version,
            content_hash,
        }) => {
            log::info!(
                "seeded builtin spark '{}' (v{}, {})",
                report.app_id,
                version,
                content_hash
            );
        }
        Ok(BuiltinSparkSeedOutcome::PreservedLocalOverride {
            version,
            recorded_update,
            ..
        }) => {
            if recorded_update {
                log::info!(
                    "preserved customized builtin spark '{}' and recorded bundled update v{}",
                    report.app_id,
                    version
                );
            } else {
                log::info!(
                    "preserved customized builtin spark '{}' and skipped previously declined bundled update v{}",
                    report.app_id,
                    version
                );
            }
        }
        Err(error) => {
            log::warn!("seed builtin spark '{}' failed: {}", report.app_id, error);
        }
    }
}

fn map_builtin_io_err(err: SparkBuiltinIoError) -> SparkPortError {
    match err {
        SparkBuiltinIoError::Io { .. } => {
            SparkPortError::new(SparkPortErrorKind::Io, err.to_string())
        }
        SparkBuiltinIoError::InvalidBundledMeta(_)
        | SparkBuiltinIoError::MarkerSerialization(_)
        | SparkBuiltinIoError::MetaSerialization(_)
        | SparkBuiltinIoError::PackageSerialization(_) => {
            SparkPortError::new(SparkPortErrorKind::Deserialization, err.to_string())
        }
    }
}

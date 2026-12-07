//! Prepare host-owned Spark Agent workspaces before session creation/restore.

use std::path::Path;

use crate::service::workspace::WorkspaceService;
use flint_spark_runtime::agent_bridge::{plan_agent_workspace, MiniAppAgentWorkspacePlan};

pub type SparkAgentWorkspacePlan = MiniAppAgentWorkspacePlan;

pub async fn prepare_agent_workspace(
    workspace_service: &WorkspaceService,
    explicit_workspace_path: Option<&str>,
    app_data_workspace: Option<&str>,
    app_data_dir: &Path,
) -> Result<SparkAgentWorkspacePlan, String> {
    let plan = plan_agent_workspace(explicit_workspace_path, app_data_workspace, app_data_dir)?;
    if plan.create_if_missing {
        tokio::fs::create_dir_all(&plan.path)
            .await
            .map_err(|e| format!("Failed to create Spark agent workspace: {e}"))?;
        workspace_service
            .register_local_workspace_record(plan.path.clone())
            .await
            .map_err(|e| format!("Failed to register Spark agent workspace: {e}"))?;
    }
    Ok(plan)
}

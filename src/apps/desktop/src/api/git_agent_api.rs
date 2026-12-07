//! Git Agent API - Provides Tauri command interface for AI Git commit message generation.
//!
//! Powered directly by `flint-kernel` (`kernel_host::commit_message`) with zero dependency on
//! the legacy `openbitfun_core::function_agents` or `AIClientFactory` stack.

use std::path::Path;
use std::sync::Arc;

use log::error;
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::kernel_host::commit_message::{
    generate_commit_message_with_kernel, CommitMessage, CommitMessageOptions,
};
use crate::kernel_host::DesktopKernelManager;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateCommitMessageRequest {
    pub repo_path: String,
    pub options: Option<CommitMessageOptions>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCommitMessageRequest {
    pub repo_path: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewCommitMessageRequest {
    pub repo_path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewCommitMessageResponse {
    pub title: String,
    pub commit_type: String,
    pub scope: Option<String>,
    pub confidence: f32,
    pub files_changed: u32,
    pub additions: u32,
    pub deletions: u32,
}

#[tauri::command]
pub async fn generate_commit_message(
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: GenerateCommitMessageRequest,
) -> Result<CommitMessage, String> {
    let opts = request.options.unwrap_or_default();
    generate_commit_message_with_kernel(
        Path::new(&request.repo_path),
        opts,
        kernel_manager.catalog(),
    )
    .await
}

#[tauri::command]
pub async fn quick_commit_message(
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: QuickCommitMessageRequest,
) -> Result<CommitMessage, String> {
    generate_commit_message_with_kernel(
        Path::new(&request.repo_path),
        CommitMessageOptions::default(),
        kernel_manager.catalog(),
    )
    .await
    .map_err(|e| {
        error!(
            "Failed to generate quick commit message: repo_path={}, error={}",
            request.repo_path, e
        );
        e
    })
}

#[tauri::command]
pub async fn preview_commit_message(
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: PreviewCommitMessageRequest,
) -> Result<PreviewCommitMessageResponse, String> {
    let message = generate_commit_message_with_kernel(
        Path::new(&request.repo_path),
        CommitMessageOptions::default(),
        kernel_manager.catalog(),
    )
    .await?;

    Ok(PreviewCommitMessageResponse {
        title: message.title,
        commit_type: format!("{:?}", message.commit_type),
        scope: message.scope,
        confidence: message.confidence,
        files_changed: message.changes_summary.files_changed,
        additions: message.changes_summary.total_additions,
        deletions: message.changes_summary.total_deletions,
    })
}

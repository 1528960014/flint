//! Product assembly for the runtime-owned workspace upload service.
use openbitfun_services_core::workspace_transfer::{
    TransferScope, UploadStatus, UploadTarget, UploadTransfers, MAX_UPLOAD_CHUNK,
};
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceUploadRequest {
    pub action: String,
    pub transfer_id: String,
    pub path: String,
    #[serde(default)]
    pub session_id: Option<String>,
    /// Owning workspace ID; authoritative when present.
    #[serde(default)]
    pub workspace_id: Option<String>,
    /// Legacy explicit file workspace for pre-ID controllers.
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub total_bytes: Option<u64>,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub expected_hash: Option<String>,
    #[serde(default)]
    pub offset: Option<u64>,
    #[serde(default)]
    pub content_base64: Option<String>,
}
fn transfers() -> &'static UploadTransfers {
    static TRANSFERS: OnceLock<UploadTransfers> = OnceLock::new();
    TRANSFERS.get_or_init(Default::default)
}

pub async fn retire_account_uploads(account_id: &str) -> Result<(), String> {
    transfers()
        .retire_account(account_id)
        .await
        .map_err(|error| error.to_string())
}

pub async fn workspace_file_upload(
    account_id: String,
    request: WorkspaceUploadRequest,
) -> Result<UploadStatus, String> {
    let (target, target_id) =
        crate::service::remote_connect::resolve_scoped_file_target_with_identity(
            &request.path,
            request.session_id.as_deref(),
            request.workspace_id.as_deref(),
            request.workspace_path.as_deref(),
            request.remote_connection_id.as_deref(),
        )
        .await?;
    upload_to_target(account_id, request, target, target_id).await
}

/// Standalone hosts own their workspace catalog instead of the global workspace
/// service. They supply an authoritative local root, never a controller path.
pub async fn local_workspace_file_upload(
    account_id: String,
    workspace_id: &str,
    root: &std::path::Path,
    request: WorkspaceUploadRequest,
) -> Result<UploadStatus, String> {
    use openbitfun_services_integrations::remote_connect::file_projection::{
        normalize_file_reference, SessionFileTarget,
    };
    if request.remote_connection_id.is_some() || request.session_id.is_some() {
        return Err("This upload needs a session or remote workspace provider".into());
    }
    let path = normalize_file_reference(&request.path)?;
    if path.starts_with("openbitfun://") {
        return Err("Runtime artifact uploads require a runtime URI provider".into());
    }
    let path = root.join(path);
    let target = SessionFileTarget {
        fs: std::sync::Arc::new(openbitfun_services_core::workspace::LocalWorkspaceFs),
        path: path.to_string_lossy().into_owned(),
        root: root.to_string_lossy().into_owned(),
        remote: false,
    };
    upload_to_target(account_id, request, target, format!("local:{workspace_id}")).await
}

async fn upload_to_target(
    account_id: String, request: WorkspaceUploadRequest,
    target: openbitfun_services_integrations::remote_connect::file_projection::SessionFileTarget,
    target_id: String,
) -> Result<UploadStatus, String> {
    use base64::Engine;
    if request.action == "begin" && is_runtime_attachment_uri(&request.path) {
        ensure_runtime_attachment_parent(&target).await?;
    }
    let scope = TransferScope {
        account_id,
        target_id,
        workspace_root: target.root,
    };
    let id = request.transfer_id;
    let result = match request.action.as_str() {
        "begin" => {
            transfers()
                .begin(
                    id,
                    scope,
                    UploadTarget {
                        fs: target.fs,
                        path: target.path,
                        remote: target.remote,
                    },
                    request.total_bytes.ok_or("Upload totalBytes is required")?,
                    request.sha256.ok_or("Upload sha256 is required")?,
                    request.expected_hash,
                )
                .await
        }
        "append" => {
            let encoded = request
                .content_base64
                .ok_or("Upload contentBase64 is required")?;
            if encoded.len() > (MAX_UPLOAD_CHUNK + 2) / 3 * 4 {
                return Err("Upload chunk exceeds the bounded transfer size".into());
            }
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|_| "Invalid upload base64")?;
            transfers()
                .append(
                    &scope,
                    &id,
                    request.offset.ok_or("Upload offset is required")?,
                    &bytes,
                )
                .await
        }
        "status" => transfers().status(&scope, &id).await,
        "finish" => transfers().finish(&scope, &id).await,
        "cancel" => {
            let status = transfers()
                .status(&scope, &id)
                .await
                .map_err(|error| error.to_string())?;
            transfers()
                .cancel(&scope, &id)
                .await
                .map_err(|error| error.to_string())?;
            Ok(status)
        }
        _ => return Err("Unknown workspace upload action".into()),
    };
    result.map_err(|error| error.to_string())
}

/// Top-level runtime directory that holds controller-supplied attachments.
const RUNTIME_ATTACHMENTS_DIR: &str = "attachments";

/// Whether `path` names a file below `openbitfun://runtime/<workspace>/attachments/`.
///
/// A controller that does not share this host's filesystem (Peer Device Mode)
/// stages its local files there; agent tools resolve the same URI on this host.
fn is_runtime_attachment_uri(path: &str) -> bool {
    use crate::service::host_bridges::runtime_uri::{
        is_openbitfun_runtime_uri, parse_openbitfun_runtime_uri,
    };
    if !is_openbitfun_runtime_uri(path) {
        return false;
    }
    parse_openbitfun_runtime_uri(path).is_ok_and(|parsed| {
        let mut segments = parsed.relative_path.split('/');
        segments.next() == Some(RUNTIME_ATTACHMENTS_DIR) && segments.count() >= 2
    })
}

/// Create the runtime-owned parent of an attachment upload.
///
/// Workspace uploads deliberately require an existing parent. Attachment
/// directories are unique per upload and owned by this runtime, so they are
/// created here, confined to the resolved runtime root.
async fn ensure_runtime_attachment_parent(
    target: &openbitfun_services_integrations::remote_connect::file_projection::SessionFileTarget,
) -> Result<(), String> {
    if target.remote {
        return Err("Runtime attachments must resolve to the executing host".into());
    }
    let root = std::path::Path::new(&target.root);
    let parent = std::path::Path::new(&target.path)
        .parent()
        .ok_or("Upload destination has no parent")?;
    if !parent.starts_with(root) || parent == root {
        return Err("Runtime attachment is outside its runtime root".into());
    }
    tokio::fs::create_dir_all(parent)
        .await
        .map_err(|error| format!("Failed to create runtime attachment directory: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn upload_requires_explicit_workspace_without_session() {
        let request = serde_json::from_value(
            json!({"action":"begin","transferId":"unused","path":"/tmp/file"}),
        )
        .unwrap();
        let error = workspace_file_upload("scope-test".into(), request)
            .await
            .unwrap_err();
        assert!(error.contains("workspace identity is required"), "{error}");
    }

    #[test]
    fn runtime_attachment_uri_requires_an_attachments_file() {
        assert!(is_runtime_attachment_uri(
            "openbitfun://runtime/ws-1/attachments/abc/report.pdf"
        ));
        assert!(!is_runtime_attachment_uri(
            "openbitfun://runtime/ws-1/attachments/report.pdf"
        ));
        assert!(!is_runtime_attachment_uri(
            "openbitfun://runtime/ws-1/plans/abc/plan.md"
        ));
        assert!(!is_runtime_attachment_uri(
            "openbitfun://runtime/ws-1/attachments/../plans/x.md"
        ));
        assert!(!is_runtime_attachment_uri(
            "/tmp/attachments/abc/report.pdf"
        ));
    }

    #[tokio::test]
    async fn upload_stays_bound_to_explicit_local_workspace() {
        let directory = tempfile::tempdir().unwrap();
        let first = directory.path().join("first");
        let second = directory.path().join("second");
        std::fs::create_dir_all(&first).unwrap();
        std::fs::create_dir_all(&second).unwrap();
        // Explicit upload scopes are registered workspace records; the path
        // is only the IO projection of the record the request names.
        let first_record =
            crate::service::workspace::legacy_compat::register_local_fixture(&first, None).await;
        let second_record =
            crate::service::workspace::legacy_compat::register_local_fixture(&second, None).await;
        let transfer = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        let account = format!("scope-{}", uuid::Uuid::new_v4());
        let make = |action: &str, workspace: &crate::service::workspace::WorkspaceInfo| {
            let root = workspace.root_path.as_path();
            json!({
                "action":action,"transferId":transfer,"path":root.join("new.txt"),
                "workspaceId":workspace.id,"workspacePath":root,
                "remoteConnectionId":"","totalBytes":5,"sha256":"2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
                "expectedHash":"","offset":0,"contentBase64":"aGVsbG8="
            })
        };
        workspace_file_upload(
            account.clone(),
            serde_json::from_value(make("begin", &second_record)).unwrap(),
        )
        .await
        .unwrap();
        assert!(workspace_file_upload(
            account.clone(),
            serde_json::from_value(make("append", &first_record)).unwrap()
        )
        .await
        .is_err());
        workspace_file_upload(
            account.clone(),
            serde_json::from_value(make("append", &second_record)).unwrap(),
        )
        .await
        .unwrap();
        workspace_file_upload(
            account,
            serde_json::from_value(make("finish", &second_record)).unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::read(second_record.root_path.join("new.txt")).unwrap(),
            b"hello"
        );
        assert!(!first_record.root_path.join("new.txt").exists());
    }

    #[cfg(not(feature = "agent-runtime"))]
    #[tokio::test]
    async fn slim_upload_rejects_unverified_roots_sessions_and_runtime_artifacts() {
        let directory = tempfile::tempdir().unwrap();
        let local = crate::service::workspace::legacy_compat::register_local_fixture(
            directory.path(),
            None,
        )
        .await;
        let unregistered = directory.path().join("unregistered");
        std::fs::create_dir(&unregistered).unwrap();
        for (session, workspace, path, reason) in [
            (None, None, "file", "cannot be resolved"),
            (
                Some("unknown-session"),
                Some(&local.id),
                "file",
                "Session-bound file access",
            ),
            (
                None,
                Some(&local.id),
                "openbitfun://runtime/ws/attachments/transfer/file",
                "Runtime artifact",
            ),
        ] {
            let request = serde_json::from_value(json!({
                "action":"begin", "transferId":"unused", "path":path, "sessionId":session,
                "workspaceId":workspace, "workspacePath":unregistered
            }))
            .unwrap();
            let error = workspace_file_upload("test".into(), request)
                .await
                .unwrap_err();
            assert!(error.contains(reason), "{error}");
        }
    }

    #[cfg(all(not(feature = "agent-runtime"), not(feature = "ssh-remote")))]
    #[tokio::test]
    async fn legacy_upload_cannot_resume_on_a_different_provider() {
        use crate::service::workspace::legacy_compat::{
            register_local_fixture, register_remote_fixture,
        };

        let directory = tempfile::tempdir().unwrap();
        let local = register_local_fixture(directory.path(), None).await;
        let root = &local.root_path;
        let transfer = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        let account = format!("test-{transfer}");
        let request = |action: &str, id: Option<&str>, connection: Option<&str>| {
            serde_json::from_value(json!({
                "action":action, "transferId":transfer, "path":"new.txt",
                "workspaceId":id, "workspacePath":root, "remoteConnectionId":connection,
                "totalBytes":5, "sha256":"2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
                "expectedHash":"", "offset":0, "contentBase64":"aGVsbG8="
            })).unwrap()
        };

        // A pre-ID caller can begin in a uniquely registered local workspace.
        workspace_file_upload(account.clone(), request("begin", None, None))
            .await
            .unwrap();
        let connection = "offline-upload-ssh";
        let remote_root = if cfg!(windows) {
            "/offline-upload".into()
        } else {
            root.to_string_lossy().into_owned()
        };
        let remote = register_remote_fixture(&remote_root, connection, "upload.example").await;
        for (id, connection, error_text) in [
            // On Unix both registered providers have the same absolute root.
            #[cfg(unix)]
            (None, None, "ambiguous"),
            (None, Some("missing-profile"), "cannot be resolved"),
            (None, Some(connection), connection),
            (Some(remote.id.as_str()), None, connection),
            (
                Some(local.id.as_str()),
                Some(connection),
                "provider does not match",
            ),
            (Some("unknown-upload-workspace"), None, "cannot be resolved"),
        ] {
            let mut append = request("append", id, connection);
            append.workspace_path = Some(remote_root.clone());
            let error = workspace_file_upload(account.clone(), append)
                .await
                .unwrap_err();
            assert!(error.contains(error_text), "{error}");
        }
        let local_request = |action| request(action, Some(&local.id), None);
        let status = workspace_file_upload(account.clone(), local_request("status"))
            .await
            .unwrap();
        assert_eq!(
            status.next_offset, 0,
            "failed requests must not advance a local upload"
        );
        assert!(!root.join("new.txt").exists());
        workspace_file_upload(account.clone(), local_request("append"))
            .await
            .unwrap();
        workspace_file_upload(account, local_request("finish"))
            .await
            .unwrap();
        assert_eq!(std::fs::read(root.join("new.txt")).unwrap(), b"hello");
    }
}
